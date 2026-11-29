/* A comparison uses real buffer lines. Filler is a display row, never a buffer edit. */
interface SideDiffColumn {
  lines: Int32Array; // aligned row -> zero-based line, or -1
  rows: Int32Array;  // real line -> aligned row
  tones: Uint8Array;
  words: Map<number, readonly number[]>;
}
interface SideDiffAlignment { columns: SideDiffColumn[]; count: number; hunks: { from: number; to: number }[] }
interface SideDiffAlignmentApi {
  align(pairs: SideDiffSuccess[], tails: boolean[]): SideDiffAlignment;
  tone(column: SideDiffColumn, row: number): SideDiffTone;
  lowerBound(rows: Int32Array, row: number): number;
}
declare var EdSideDiffAlignment: SideDiffAlignmentApi;

(function () {
'use strict';
const tones: SideDiffTone[] = ['', 'diff-add', 'diff-remove', 'diff-change', 'diff-gap'];
interface Pair {
  counts: number[];
  // Unchanged ranges stay implicit until the final projection is built.
  changes: SideDiffHunk[];
}
interface Cell { line: number; color: number; spans?: readonly number[] }
const gap: Cell = { line: -1, color: 4 };

function* pairRows(pair: Pair): Generator<readonly [Cell, Cell], void> {
  let l = 0, r = 0;
  for (const h of pair.changes) {
    while (l < h.leftFrom) yield [{ line: l++, color: 0 }, { line: r++, color: 0 }];
    for (const row of h.rows) {
      const both = row.left >= 0 && row.right >= 0;
      yield [row.left < 0 ? gap : { line: row.left, color: both ? 3 : 2, spans: row.leftSpans },
        row.right < 0 ? gap : { line: row.right, color: both ? 3 : 1, spans: row.rightSpans }];
    }
    l = h.leftTo; r = h.rightTo;
  }
  while (l < pair.counts[0]) yield [{ line: l++, color: 0 }, { line: r++, color: 0 }];
}

function column(lines: number, capacity: number): SideDiffColumn {
  return { lines: new Int32Array(capacity), rows: new Int32Array(lines), tones: new Uint8Array(capacity), words: new Map() };
}

function align(pairs: SideDiffSuccess[], tails: boolean[]): SideDiffAlignment {
  const a = pairs[0], b = pairs[1];
  const counts = b ? [a.leftLines, a.rightLines, b.rightLines] : [a.leftLines, a.rightLines];
  const capacity = counts.reduce((n, count) => n + count, 1);
  const columns = counts.map((n, i) => column(n + Number(tails[i]), capacity));
  const hunks: SideDiffAlignment['hunks'] = [];
  let count = 0, from = -1;
  function put(i: number, cell: Cell) {
    const c = columns[i];
    c.lines[count] = cell.line;
    c.tones[count] = cell.color;
    if (cell.line >= 0) c.rows[cell.line] = count;
    if (cell.spans?.length) c.words.set(count, cell.spans);
  }
  function advance(changed: boolean) {
    if (changed) { if (from < 0) from = count; }
    else if (from >= 0) { hunks.push({ from, to: count }); from = -1; }
    count++;
  }
  if (!b) {
    // Directly fill common runs: this is the large, mostly equal case.
    let l = 0, r = 0;
    const [left, right] = columns;
    function common(until: number) {
      if (l < until && from >= 0) { hunks.push({ from, to: count }); from = -1; }
      while (l < until) {
        left.lines[count] = l; left.rows[l++] = count;
        right.lines[count] = r; right.rows[r++] = count++;
      }
    }
    for (const h of a.hunks) {
      common(h.leftFrom);
      for (const v of h.rows) {
        const both = v.left >= 0 && v.right >= 0;
        put(0, v.left < 0 ? gap : { line: v.left, color: both ? 3 : 2, spans: v.leftSpans });
        put(1, v.right < 0 ? gap : { line: v.right, color: both ? 3 : 1, spans: v.rightSpans });
        advance(true);
      }
      l = h.leftTo; r = h.rightTo;
    }
    common(a.leftLines);
  } else {
    // Align both pairwise projections on the live result. Pair insertions at a shared boundary,
    // then emit the shared result line. Each real line occurs exactly once in its column.
    const lr = pairRows({ counts: counts.slice(0, 2), changes: a.hunks });
    const rt = pairRows({ counts: counts.slice(1), changes: b.hunks });
    let l = lr.next(), r = rt.next();
    while (!l.done || !r.done) {
      const x = l.value, y = r.value;
      if ((x && x[1].line < 0) || (y && y[0].line < 0)) {
        const lhs = x && x[1].line < 0, rhs = y && y[0].line < 0;
        put(0, lhs ? x[0] : gap); put(1, gap); put(2, rhs ? y[1] : gap);
        if (lhs) l = lr.next();
        if (rhs) r = rt.next();
        advance(true);
      } else {
        // Both streams contain every result line, so if either ends here, both do.
        const left = x![0], midA = x![1], midB = y![0], right = y![1];
        put(0, left); put(1, midA.color >= midB.color ? midA : midB); put(2, right);
        l = lr.next(); r = rt.next();
        advance(!!(left.color || midA.color || midB.color || right.color));
      }
    }
  }
  if (from >= 0) hunks.push({ from, to: count });
  // The editor has an insertion point after a final newline. Give it a row without adding a diff.
  // An entirely empty pane can put that point on its first filler row instead.
  if (tails.some((yes, i) => yes && (counts[i] > 0 || count === 0))) {
    for (let i = 0; i < columns.length; i++) {
      const hasTail = tails[i] && (counts[i] > 0 || count === 0);
      put(i, hasTail ? { line: counts[i], color: 0 } : { line: -1, color: 0 });
    }
    count++;
  }
  for (let i = 0; i < columns.length; i++) if (!counts[i] && tails[i]) columns[i].rows[0] = 0;
  return { columns, count, hunks };
}

function lowerBound(rows: Int32Array, row: number) {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid] < row) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

globalThis.EdSideDiffAlignment = { align, tone: (c, r) => tones[c.tones[r]], lowerBound };
})();
