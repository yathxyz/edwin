/// <reference path="./fuzzy.d.ts" />
/* Minibuffer scoring, shared by the owner and all three worker transports. Offsets are UTF-16,
   like the editor's other display runs. All terms must match, but they need not be in order. */
(function () {
'use strict';
interface FuzzyTerm { word: string; chars: string[]; fold: boolean; prefix?: Int32Array }
interface FuzzyWorkerList { list: FuzzyList; lower?: string[] }
interface FuzzyMarks { pool: FuzzySpan[]; row: FuzzySpan[] }

function fuzzyTerms(query: string): FuzzyTerm[] {
  return query.trim().split(/\s+/u).filter(Boolean).map(raw => {
    const fold = raw === raw.toLowerCase(), word = fold ? fuzzyFold(raw) : raw, chars = [...word];
    // Native substring search is fast for short terms. For long terms a KMP table
    // bounds the total work even when the candidate has many overlapping hits.
    if (word.length <= 16) return { word, chars, fold };
    const prefix = new Int32Array(word.length);
    for (let i = 1, j = 0; i < word.length; i++) {
      while (j && word.charCodeAt(i) !== word.charCodeAt(j)) j = prefix[j - 1];
      if (word.charCodeAt(i) === word.charCodeAt(j)) j++;
      prefix[i] = j;
    }
    return { word, chars, fold, prefix };
  });
}
function fuzzyFold(text: string) {
  const lower = text.toLowerCase();
  // Neutralize contextual final sigma, and keep dotted I from expanding into two code units.
  return (lower.length === text.length ? lower : text.replaceAll('İ', 'i').toLowerCase()).replaceAll('ς', 'σ');
}
function fuzzyBoundary(text: string, i: number) {
  if (!i) return 22;
  const prev = text.charCodeAt(i - 1), next = text.charCodeAt(i);
  if (prev === 47 || prev === 92) return 26; // component starts
  if (prev >= 97 && prev <= 122) return next >= 65 && next <= 90 ? 19 : 0;
  if (prev >= 65 && prev <= 90 || prev >= 48 && prev <= 57 || prev >= 128) return 0;
  return 19;
}
function fuzzyBegin(text: string, at: number) {
  return 12 + fuzzyBoundary(text, at) - Math.min(12, at) * 0.3;
}
function fuzzyStep(text: string, at: number, end: number) {
  return at === end ? 44 : 12 + fuzzyBoundary(text, at) - 2 * Math.min(24, at - end);
}
function fuzzyStart(text: string, hay: string, first: string, from: number, second: number) {
  let best = -Infinity, start = from;
  const limit = second - first.length;
  for (let at = from; at >= 0 && at <= limit; at = hay.indexOf(first, at + first.length)) {
    const score = fuzzyBegin(text, at) + fuzzyStep(text, second, at + first.length);
    if (score > best) { best = score; start = at; }
    if (at === limit) break;
  }
  return start;
}
function fuzzyMark(marks: FuzzyMarks, start: number, end: number) {
  // Reuse pair objects across rows; only the compact, merged runs leave the ranker.
  let pair = marks.pool[marks.row.length];
  if (pair) { pair[0] = start; pair[1] = end; }
  else { pair = [start, end]; marks.pool.push(pair); }
  marks.row.push(pair);
}
function fuzzyCapture(hay: string, chars: string[], start: number, last: number, marks: FuzzyMarks) {
  if (last < 0) {
    let from = start, end = start + chars[0].length;
    for (let j = 1; j < chars.length; j++) {
      const ch = chars[j], at = hay.indexOf(ch, end);
      if (at !== end) { fuzzyMark(marks, from, end); from = at; }
      end = at + ch.length;
    }
    fuzzyMark(marks, from, end);
  } else {
    const base = marks.row.length;
    let from = last, end = last + chars[chars.length - 1].length;
    for (let j = chars.length - 2; j >= 0; j--) {
      const ch = chars[j], at = j ? hay.lastIndexOf(ch, from - ch.length) : start;
      if (at + ch.length !== from) { fuzzyMark(marks, from, end); end = at + ch.length; }
      from = at;
    }
    fuzzyMark(marks, from, end);
    const row = marks.row;
    for (let l = base, r = row.length - 1; l < r; l++, r--) {
      const pair = row[l]; row[l] = row[r]; row[r] = pair;
    }
  }
}
function fuzzyTerm(text: string, hay: string, { word, chars, prefix }: FuzzyTerm, marks?: FuzzyMarks) {
  if (word.length > hay.length) return -Infinity;
  let best = -Infinity, bestAt = -1, bestLast = -1, contiguous = true;
  const n = chars.length, first = chars[0], run = 44 * (n - 1);
  for (let at = -1, i = 0, j = 0;;) {
    if (!prefix) {
      at = hay.indexOf(word, at < 0 ? 0 : at + first.length);
      if (at < 0) break;
    } else {
      while (i < hay.length && j < word.length) {
        const c = hay.charCodeAt(i++);
        while (j && c !== word.charCodeAt(j)) j = prefix[j - 1];
        if (c === word.charCodeAt(j)) j++;
      }
      if (j !== word.length) break;
      at = i - word.length;
      j = prefix[j - 1];
    }
    const score = fuzzyBegin(text, at) + run + (word.length === hay.length ? 24 : 0);
    if (score > best) { best = score; bestAt = at; }
    // No later contiguous hit can have a stronger boundary or a smaller position penalty.
    if (best >= 38 + run - Math.min(12, at + first.length) * 0.3) break;
  }
  // A gap contributes at most 36 rather than 44. Skip this pass if it cannot win.
  if (n > 1 && best < 38 + run - 8) {
    // Score the earliest and the backward-tightened alignments in each greedy
    // match window, choosing the best start before the second character in either.
    // Moving to the end of each match bounds the total scan, even with many starts.
    search: for (let cursor = 0;;) {
      const from = hay.indexOf(first, cursor);
      if (from < 0) break;
      const second = hay.indexOf(chars[1], from + first.length);
      if (second < 0) break;
      let last = second, end = second + chars[1].length, forward = 0;
      for (let j = 2; j < n; j++) {
        const ch = chars[j], at = hay.indexOf(ch, end);
        if (at < 0) break search;
        forward += fuzzyStep(text, at, end); last = at; end = at + ch.length;
      }
      cursor = end;
      const start = fuzzyStart(text, hay, first, from, second);
      forward += fuzzyBegin(text, start) + fuzzyStep(text, second, start + first.length);
      if (forward > best) { best = forward; bestAt = start; bestLast = -1; contiguous = false; }
      if (n === 2) continue;
      let next = last, backward = 0;
      for (let j = n - 2; j > 0; j--) {
        const ch = chars[j], at = hay.lastIndexOf(ch, next - ch.length);
        backward += fuzzyStep(text, next, at + ch.length); next = at;
      }
      const tight = next === second ? start : fuzzyStart(text, hay, first, from, next);
      backward += fuzzyBegin(text, tight) + fuzzyStep(text, next, tight + first.length);
      if (backward > best) { best = backward; bestAt = tight; bestLast = last; contiguous = false; }
    }
  }
  if (marks && bestAt >= 0) {
    if (contiguous) fuzzyMark(marks, bestAt, bestAt + word.length);
    else fuzzyCapture(hay, chars, bestAt, bestLast, marks);
  }
  return best;
}
const fuzzyByStart = (a: FuzzySpan, b: FuzzySpan) => a[0] - b[0];
function fuzzyPackRow(row: FuzzySpan[], spans: number[], multipleTerms: boolean) {
  if (!row.length) return;
  if (multipleTerms && row.length > 1) row.sort(fuzzyByStart);
  let [start, end] = row[0];
  for (let i = 1; i < row.length; i++) {
    const [lo, hi] = row[i];
    if (lo <= end) end = Math.max(end, hi);
    else { spans.push(start, end); start = lo; end = hi; }
  }
  spans.push(start, end);
}
// Stable runs keep both collation and merging interruptible on the input thread.
// The common already-ordered case needs neither a scratch array nor a sort.
function* sortedSteps<T>(rows: T[], compare: (a: T, b: T) => number): Generator<void, T[]> {
  const n = rows.length, run = 128;
  let deadline = performance.now() + 4, sorted = true;
  for (let i = 1; i < n; i++) {
    if (compare(rows[i - 1], rows[i]) > 0) { sorted = false; break; }
    if (!(i & 127) && performance.now() >= deadline) { yield; deadline = performance.now() + 4; }
  }
  if (sorted) return rows;
  if (n <= run) return rows.sort(compare);
  let src = rows, dst = new Array<T>(n);
  for (let start = 0; start < n; start += run) {
    const batch = src.slice(start, start + run).sort(compare);
    for (let i = 0; i < batch.length; i++) src[start + i] = batch[i];
    if (performance.now() >= deadline) { yield; deadline = performance.now() + 4; }
  }
  for (let width = run; width < n; width *= 2) {
    for (let start = 0; start < n; start += width * 2) {
      const mid = Math.min(start + width, n), end = Math.min(mid + width, n);
      let a = start, b = mid;
      for (let i = start; i < end; i++) {
        dst[i] = b >= end || a < mid && compare(src[a], src[b]) <= 0 ? src[a++] : src[b++];
        if (!(i & 127) && performance.now() >= deadline) { yield; deadline = performance.now() + 4; }
      }
    }
    [src, dst] = [dst, src];
  }
  return src;
}

function* fuzzyRankSteps(list: FuzzyList, opts: FuzzyQuery, cached: FuzzyWorkerList | undefined, highlight: boolean, slice = false): Generator<void, FuzzyRanks> {
  const { labels, keys = labels, groups, display } = list;
  const { query, usage, def, sourceOrder, exact } = opts;
  const terms = fuzzyTerms(query), fold = terms.some(t => t.fold);
  const folded = fold && cached ? (cached.lower ??= labels.map(fuzzyFold)) : undefined;
  const out: number[] = [], scores = new Float64Array(labels.length);
  const packed = highlight && terms.length ? {
    marks: { pool: [], row: [] } as FuzzyMarks,
    offsets: new Int32Array(labels.length + 1), spans: [] as number[],
  } : undefined;
  let deadline = slice ? performance.now() + 6 : Infinity;
  for (let i = 0; i < labels.length; i++) {
    if (slice && (i & 15) === 0 && performance.now() >= deadline) {
      yield;
      deadline = performance.now() + 6;
    }
    if (packed) { packed.offsets[i] = packed.spans.length; packed.marks.row.length = 0; }
    const label = labels[i], view = packed ? display?.[i] ?? label : label, key = keys[i];
    const exactMatch = exact && key === exact, same = view === label;
    if (exactMatch) scores[i] = Infinity;
    else {
      const lower = fold ? (folded?.[i] ?? fuzzyFold(label)) : label, marks = same ? packed?.marks : undefined;
      let score = 0;
      for (const t of terms) {
        const s = fuzzyTerm(label, t.fold ? lower : label, t, marks);
        if (s === -Infinity) { score = s; break; }
        score += s;
      }
      if (score === -Infinity) continue;
      scores[i] = score + (usage && Object.hasOwn(usage, key) ? usage[key] : 0) + (!terms.length && key === def ? 100 : 0);
    }
    if (packed) {
      if (exactMatch || !same) {
        const lower = fold ? ((same ? folded?.[i] : undefined) ?? fuzzyFold(view)) : view;
        for (const t of terms) fuzzyTerm(view, t.fold ? lower : view, t, packed.marks);
      }
      fuzzyPackRow(packed.marks.row, packed.spans, terms.length > 1);
    }
    out.push(i);
  }
  const compare = (a: number, b: number) => (groups ? groups[a] - groups[b] : 0) || scores[b] - scores[a] || (sourceOrder ? 0
    : (terms.length ? labels[a].length - labels[b].length : 0) || (labels[a] < labels[b] ? -1 : labels[a] > labels[b] ? 1 : 0));
  const indices = Int32Array.from(slice ? yield* sortedSteps(out, compare) : out.sort(compare));
  if (!packed) return { indices };
  packed.offsets[labels.length] = packed.spans.length;
  const offsets = new Int32Array(indices.length + 1), spans = new Int32Array(packed.spans.length);
  let next = 0;
  for (let row = 0; row < indices.length; row++) {
    offsets[row] = next;
    const i = indices[row], end = packed.offsets[i + 1];
    for (let k = packed.offsets[i]; k < end; k++) spans[next++] = packed.spans[k];
  }
  offsets[indices.length] = next;
  return { indices, offsets, spans };
}
function fuzzyRankWithMarks(list: FuzzyList, opts: FuzzyQuery, cached?: FuzzyWorkerList, highlight = !!opts.highlight): FuzzyRanks {
  const result = fuzzyRankSteps(list, opts, cached, highlight).next();
  return result.value as FuzzyRanks; // Without slicing the generator never yields.
}
async function fuzzyRankIncremental(list: FuzzyList, opts: FuzzyQuery, current: () => boolean): Promise<FuzzyRanks | null> {
  const rows = fuzzyRankSteps(list, opts, undefined, !!opts.highlight, true);
  while (current()) {
    const result = rows.next();
    if (result.done) return result.value;
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 0);
    await promise;
  }
  return null;
}
function fuzzyRank(list: FuzzyList, opts: FuzzyQuery): Int32Array {
  return fuzzyRankWithMarks(list, opts, undefined, false).indices;
}
function fuzzyListJob(args: { key: number; list: FuzzyList }, ctx: { state: Map<string, unknown> }) {
  ctx.state.set('list:' + args.key, { list: args.list } satisfies FuzzyWorkerList);
  return true;
}
function fuzzyUnlistJob(args: { key: number }, ctx: { state: Map<string, unknown> }) {
  ctx.state.delete('list:' + args.key);
  return true;
}
function fuzzyRankJob(args: FuzzyQuery & { key: number }, ctx: { state: Map<string, unknown> }) {
  const cached = ctx.state.get('list:' + args.key) as FuzzyWorkerList | undefined;
  if (!cached) throw new Error('No candidate list for fuzzy rank');
  return fuzzyRankWithMarks(cached.list, args, cached);
}
globalThis.EdFuzzy = { rank: fuzzyRank, rankWithMarks: fuzzyRankWithMarks, rankIncremental: fuzzyRankIncremental, sortedSteps, listJob: fuzzyListJob, unlistJob: fuzzyUnlistJob, rankJob: fuzzyRankJob,
  deps: [fuzzyRankWithMarks, fuzzyRankSteps, sortedSteps, fuzzyTerms, fuzzyFold, fuzzyBoundary, fuzzyBegin, fuzzyStep, fuzzyStart, fuzzyMark, fuzzyCapture, fuzzyTerm, fuzzyByStart, fuzzyPackRow] };
})();
