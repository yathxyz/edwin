/* Minibuffer scoring, shared by the owner and all three worker transports. Offsets are UTF-16,
   like the editor's other display runs. All terms must match, but they need not be in order. */
interface FuzzyList {
  labels: string[];
  keys?: string[];
  groups?: Int32Array;
}
interface FuzzyQuery {
  query: string;
  usage?: Record<string, number>;
  def?: string;
  sourceOrder?: boolean;
  exact?: string;
}
type FuzzySpan = [number, number];
interface FuzzyTerm { word: string; chars: string[]; fold: boolean }
interface FuzzyJobCtx { state: Map<string, unknown> }
interface FuzzyWorkerList { list: FuzzyList; lower?: string[] }
declare var EdFuzzy: {
  rank(list: FuzzyList, opts: FuzzyQuery): Int32Array;
  marks(text: string, query: string): FuzzySpan[];
  listJob(args: { key: number; list: FuzzyList }, ctx: FuzzyJobCtx): boolean;
  unlistJob(args: { key: number }, ctx: FuzzyJobCtx): boolean;
  rankJob(args: FuzzyQuery & { key: number }, ctx: FuzzyJobCtx): Int32Array;
  deps: Function[];
};

(function () {
'use strict';

function fuzzyTerms(query: string): FuzzyTerm[] {
  return query.trim().split(/\s+/u).filter(Boolean).map(word => ({ word, chars: [...word], fold: word === word.toLowerCase() }));
}
function fuzzyLower(text: string) {
  const lower = text.toLowerCase();
  // U+0130 expands to two code units under default lowercasing. Keep display offsets stable.
  return lower.length === text.length ? lower : text.replace(/\u0130/g, 'i').toLowerCase();
}
function fuzzyBoundary(text: string, i: number) {
  if (!i) return 22;
  const prev = text.charCodeAt(i - 1), next = text.charCodeAt(i);
  if (prev === 47 || prev === 92) return 26; // component starts
  if (prev >= 97 && prev <= 122) return next >= 65 && next <= 90 ? 19 : 0;
  if (prev >= 65 && prev <= 90 || prev >= 48 && prev <= 57 || prev >= 128) return 0;
  return 19;
}
function fuzzyTerm(text: string, hay: string, { word, chars }: FuzzyTerm, marks?: FuzzySpan[]) {
  let best = -Infinity, bestAt = -1;
  const first = chars[0], consecutive = 44, run = consecutive * (chars.length - 1);
  // Contiguous runs need just one native string search. Skip the gap scan when even a
  // best-case gapped alignment (38 for its first character, 36 across a gap) can't win.
  for (let at = hay.indexOf(word); at >= 0; at = hay.indexOf(word, at + first.length)) {
    const score = 12 + fuzzyBoundary(text, at) + run - Math.min(12, at) * 0.3 + (word.length === text.length ? 24 : 0);
    if (score > best) { best = score; bestAt = at; }
  }
  // For each possible start, take the earliest available following positions. A component
  // or word start can beat an earlier loose match.
  search: for (let start = chars.length > 1 && best < 38 + run - (consecutive - 36) ? hay.indexOf(first) : -1;
    start >= 0; start = hay.indexOf(first, start + first.length)) {
    let score = 12 + fuzzyBoundary(text, start), end = start + first.length;
    for (let j = 1; j < chars.length; j++) {
      const ch = chars[j], at = hay.indexOf(ch, end);
      if (at < 0) break search; // a later start cannot complete this subsequence either
      if (at === end) score += consecutive;
      else {
        score += 12 + fuzzyBoundary(text, at) - 2 * Math.min(24, at - end);
      }
      end = at + ch.length;
    }
    score -= Math.min(12, start) * 0.3;
    // Contiguous runs (including exact matches) were already scored above.
    if (score > best) { best = score; bestAt = start; }
  }
  if (marks && bestAt >= 0) {
    let from = bestAt;
    for (const ch of chars) {
      const at = hay.indexOf(ch, from);
      from = at + ch.length; marks.push([at, from]);
    }
  }
  return best;
}
function fuzzyRank(list: FuzzyList, opts: FuzzyQuery, folded?: string[]): Int32Array {
  const { labels, keys = labels, groups } = list;
  const { query, usage, def, sourceOrder, exact } = opts;
  const terms = fuzzyTerms(query), fold = terms.some(t => t.fold);
  const out: number[] = [], scores = new Float64Array(labels.length);
  for (let i = 0; i < labels.length; i++) {
    if (exact && keys[i] === exact) { scores[i] = Infinity; out.push(i); continue; }
    const label = labels[i], lower = fold ? (folded?.[i] ?? fuzzyLower(label)) : label;
    let score = 0;
    for (const t of terms) {
      const s = fuzzyTerm(label, t.fold ? lower : label, t);
      if (s === -Infinity) { score = s; break; }
      score += s;
    }
    if (score === -Infinity) continue;
    scores[i] = score + (usage && Object.hasOwn(usage, keys[i]) ? usage[keys[i]] : 0) + (!terms.length && keys[i] === def ? 100 : 0);
    out.push(i);
  }
  out.sort((a, b) => (groups ? groups[a] - groups[b] : 0) || scores[b] - scores[a] || (sourceOrder ? 0
    : (terms.length ? labels[a].length - labels[b].length : 0) || (labels[a] < labels[b] ? -1 : labels[a] > labels[b] ? 1 : 0)));
  return Int32Array.from(out);
}
function fuzzyMarks(text: string, query: string): FuzzySpan[] {
  const terms = fuzzyTerms(query), lower = terms.some(t => t.fold) ? fuzzyLower(text) : text, marks: FuzzySpan[] = [];
  for (const t of terms) fuzzyTerm(text, t.fold ? lower : text, t, marks);
  marks.sort((a, b) => a[0] - b[0]);
  const out: FuzzySpan[] = [];
  for (const span of marks) {
    const last = out[out.length - 1];
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else out.push(span);
  }
  return out;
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
  if (args.query && !cached.lower) cached.lower = cached.list.labels.map(fuzzyLower);
  return fuzzyRank(cached.list, args, cached.lower);
}
globalThis.EdFuzzy = { rank: fuzzyRank, marks: fuzzyMarks, listJob: fuzzyListJob, unlistJob: fuzzyUnlistJob, rankJob: fuzzyRankJob,
  deps: [fuzzyRank, fuzzyTerms, fuzzyLower, fuzzyBoundary, fuzzyTerm] };
})();
