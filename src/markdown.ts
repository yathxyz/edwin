/* markdown-mode for Edwin (spec §10.1, R10.1-R10.5): the lexer that gives every shown character a face,
   the display overlays that show a ((block reference)) as the text it names, and the primitives behind
   the commands of scm/markdown.scm. The mode and the notes index read the same grammar from scm/notes-syntax.scm.

   Font-lock classifies only the displayed segment. Fence context comes from a sparse per-buffer index
   updated from edited lines (hooks.edited); starting inside a table reuses the context of preceding rows.
   Both frame renderers use the same face classes. Browser CSS maps them to the board's --syn-* tokens
   (R9.10) through the --md-* variables below.

   A reference is drawn as its resolved text by a pass over the rendered lines (hooks.renderOverlay): the
   renderer emits spans of classes and text only, so the span of a reference that is not on the point's
   line gets the resolved text put in place after the lines are drawn. Resolution uses address.scm
   (block-address, resolve-address) over the open pages, then resolve-ref-function (bound by the frame
   runtime), then the notes index when this runtime is the server image. */
(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks, EC = globalThis.EvilCore;
const { intern, signal, truthy, listOf, arr, NIL, Sym } = L;
const { D, CMD } = L;
const { bol, eol, physicalContentEnd, lineStartB } = Ed;
const cur = () => E.current;
const str = (x: SchemeValue) => { if (typeof x !== 'string') signal('wrong-type-argument', 'expected a string, got', x); return x as string; };
const num = (x: SchemeValue) => { if (typeof x !== 'number') signal('wrong-type-argument', 'expected an integer, got', x); return Math.trunc(x as number); };
const MD = { gen: 0, stats: { lexed: 0, lexCalls: 0, fenceScans: 0, fenceUpdates: 0, emphasisLookups: 0, emphasisPaint: 0, tableRows: 0 }, shift: false, rcache: new Map() };
const isMd = (b: EdBuffer | null | undefined) => !!b && (b.mode === 'markdown-mode' || (Ed.modeParents.size > 0 && Ed.modeChain(b.mode).includes('markdown-mode')));
const mdBuffers = () => E.buffers.filter(isMd);

/* ---------- the shipped Scheme through require ----------
   load-path gets a last entry, edwin:scm, whose files are the shipped Scheme the host carries (the page's
   files fetched from scm/ in a browser, read from scm/ under Node).
const SHIPPED = 'edwin:scm';
{
  const prev = L.S.hooks.readFile;
  L.S.hooks.readFile = p => {
    const m = /^edwin:scm\/([^/]+)$/.exec(String(p));
    if (m) { const t = Ed.host.config(m[1]); return t === null || t === undefined ? null : t; }
    return prev ? prev(p) : null;
  };
  const lp = arr(L.get('load-path') ?? NIL);
  if (!lp.includes(SHIPPED)) L.set('load-path', listOf([...lp, SHIPPED]));
}

/* ---------- the grammar: notes-syntax.scm's regexps and keywords, compiled once per value ---------- */
const LIST_PREFIX = /^(\s*)([-*+]|\d+[.)])\s+/;
const FENCE_NAME = 'notes-fence-regexp';
const DEFAULTS: Record<string, string> = {
  'notes-wiki-link-regexp': '\\[\\[([^\\[\\]\\n|]+?)(?:\\|([^\\[\\]\\n]*))?\\]\\]',
  'notes-block-ref-regexp': '\\(\\(([^()\\n]+?)\\)\\)',
  'notes-inline-link-regexp': '(?<!!|(?<!\\\\)(?:\\\\\\\\)*\\\\)\\[((?:\\\\.|[^\\\\\\[\\]\\n])*\\\\?)\\]\\(((?:[^\\])\\s]|\\](?!\\())+)\\)',
  'notes-anchor-regexp': '(?:^|\\s)\\^([A-Za-z0-9_-]+)\\s*$',
  'notes-field-regexp': '^\\s*(?:[-*+]\\s+)?([A-Za-z][\\w-]*)::\\s*(.*?)\\s*$',
  'notes-md-heading-regexp': '^(#{1,6})[ \\t]+(.*?)[ \\t]*$',
  'notes-md-setext-regexp': '^(=+|-+)[ \\t]*$',
  'notes-list-item-regexp': LIST_PREFIX.source + '(.*)$',
  'notes-inline-tag-regexp': '(?:^|[\\s(])#([A-Za-z][\\w/-]*)',
  [FENCE_NAME]: '^[ \\t]*(`{3,}|~{3,})',
  'notes-url-regexp': '^(?:https?|mailto|ftp):',
};
const rxCache = new Map<string, { src: SchemeValue; re: RegExp }>();
function rx(name: string, flags = '', value = L.get(name)) {
  const src = typeof value === 'string' ? value : DEFAULTS[name];
  const key = name + '/' + flags, c = rxCache.get(key);
  if (c && c.src === src) return c.re;
  let re; try { re = new RegExp(src, flags); } catch (e) { re = new RegExp(DEFAULTS[name], flags); }
  rxCache.set(key, { src, re });
  return re;
}
/* Different owners can use different fence grammars without evicting each other's fence cache. */
const fenceRegexps = new WeakMap<MdFenceBuffer, { src: string; re: RegExp }>();
function fenceRegexp(b: MdFenceBuffer) {
  const value = Ed.localValue(b, FENCE_NAME), src = typeof value === 'string' ? value : DEFAULTS[FENCE_NAME];
  const c = fenceRegexps.get(b);
  if (c?.src === src) return c.re;
  const re = rx(FENCE_NAME, '', src);
  fenceRegexps.set(b, { src, re });
  return re;
}
function invalidateFencePolicy(b: EdBuffer) {
  if (b.excerpt) return;
  b._mdf = undefined;
  b._mlx = undefined;
  Ed.releaseExcerpt(b);
}
// Retire on assignment, not on the next parse: the same pattern might be restored before that parse.
Ed.localize(FENCE_NAME).changed = b => {
  if (b) invalidateFencePolicy(b);
  else for (const buf of E.buffers) if (!buf.locals?.has(FENCE_NAME)) invalidateFencePolicy(buf);
  MD.gen++;
  Ed.scheduleRender();
};
/* The keyword sets {all, done, src} from notes-task-keywords and notes-done-keywords (the shared table). */
let kwCache: MdKeywords | null = null;
function taskKeywords() {
  const v = L.get('notes-task-keywords'), d = L.get('notes-done-keywords');
  if (kwCache && kwCache.src === v && kwCache.dsrc === d) return kwCache;
  const all = v ? arr(v).map(String) : ['TODO', 'NEXT', 'WAITING', 'HOLD', 'SOMEDAY', 'DONE', 'CANCELLED', 'DOING', 'NOW', 'LATER'];
  const done = d ? arr(d).map(String) : ['DONE', 'CANCELLED'];
  return kwCache = { src: v, dsrc: d, all, done };
}
/* The task keyword at K in LINE, followed by a blank or the end: the keyword, or null. */
function keywordAt(line: string, k: number, kw: MdKeywords) {
  for (const w of kw.all) if (line.startsWith(w, k) && (k + w.length === line.length || line[k + w.length] === ' ' || line[k + w.length] === '\t')) return w;
  return null;
}

/* ---------- faces: a class per character of the shown segment ---------- */
const DEFAULT_KWS = ['todo', 'next', 'waiting', 'hold', 'someday', 'done', 'cancelled', 'doing', 'now', 'later'];
const FACES = ['', 'markdown-heading-1', 'markdown-heading-2', 'markdown-heading-3', 'markdown-heading-4', 'markdown-heading-5', 'markdown-heading-6',
  'markdown-markup', 'markdown-bold', 'markdown-italic', 'markdown-bold-italic', 'markdown-strike', 'markdown-code', 'markdown-code-block', 'markdown-fence',
  'markdown-link', 'markdown-url', 'markdown-image', 'markdown-wiki-link', 'markdown-block-ref', 'markdown-block-ref-display',
  'markdown-anchor', 'markdown-tag', 'markdown-list', 'markdown-checkbox', 'markdown-checkbox-done',
  ...DEFAULT_KWS.map(k => 'markdown-task-' + k), 'markdown-task-other', 'markdown-task-other-done', 'markdown-task-done-text',
  'markdown-field-key', 'markdown-quote', 'markdown-table', 'markdown-table-delimiter',
  'markdown-hr', 'markdown-front-matter', 'markdown-hidden'];
const F: Record<string, number> = {}; FACES.forEach((nm, i) => { if (nm) F[nm.replace(/^markdown-/, '')] = i; });
const taskFace = (w: string, kw: MdKeywords) => { const i = FACES.indexOf('markdown-task-' + w.toLowerCase()); return i > 0 ? i : kw.done.includes(w) ? F['task-other-done'] : F['task-other']; };
const HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const TABLE_DELIM_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const PUNCT = /[\p{P}\p{S}]/u, SPACE = /\s/;
const CLOSE_HEADING = /[ \t]+(#+)[ \t\r]*$/;
/* Stable IDs may precede a block anchor or ATX closer. */
const HEADING_ID = /[ \t]+\{#([\w-]+)\}(?:[ \t]+\^[\w-]+)?(?:[ \t]+#+)?[ \t]*\r?$/;
const headingIdentifier = (line: string) => HEADING_ID.exec(line)?.[1] ?? null;
const BOX = /^\[([ xX-])\]/;
const CHECKBOX = new RegExp(BOX.source + '(?:[ \\t]+|$)');
function escaped(s: string, i: number) {
  let n = i; while (n > 0 && s[n - 1] === '\\') n--;
  return !!((i - n) & 1);
}
function tablePipe(line: string, from = 0) {
  for (let i = line.indexOf('|', from); i >= 0; i = line.indexOf('|', i + 1)) if (!escaped(line, i)) return i;
  return -1;
}
const tableContexts = new WeakMap<EdBuffer, { ver: number; head: RegExp; item: RegExp; fence: RegExp; rows: Map<number, boolean> }>();

/* The lines of B that are comments to be shown short, or null. */
function commentRegexp(b: EdBuffer): RegExp | null {
  try {
    let value = Ed.localValue(b, 'markdown-comment-regexp');
    if (truthy(value) && typeof value !== 'string') value = L.apply(L.toFn(value));
    if (typeof value !== 'string') return null;
    let re = commentRegexps.get(value);
    if (!re) commentRegexps.set(value, re = new RegExp(value, 'd'));
    return re;
  } catch { return null; }
}
const commentRegexps = new Map<string, RegExp>();
/* Code has precedence over images and other inline markup. The scanner and font-lock must agree on
   which backticks close a span, even if an earlier run did not find a matching delimiter. */
function codeSpans(s: string, visit: (start: number, openEnd: number, close: number, end: number) => void) {
  const code = /`+/g;
  let m;
  while ((m = code.exec(s))) {
    const i = m.index + (escaped(s, m.index) ? 1 : 0), end = code.lastIndex;
    if (i >= end) continue;
    const open = i === m.index ? m[0] : m[0].slice(1);
    for (let j = s.indexOf(open, end); j >= 0; j = s.indexOf(open, j + open.length)) {
      if (s[j - 1] === '`' || s[j + open.length] === '`') continue;
      code.lastIndex = j + open.length;
      visit(i, end, j, code.lastIndex);
      break;
    }
  }
}

/* A title, if present, ends before the image's closing paren. Parens in a title are literal. */
function imageTitleEnd(s: string, i: number) {
  const q = s[i];
  if (q !== '"' && q !== "'") return -1;
  for (let j = s.indexOf(q, i + 1); j >= 0; j = s.indexOf(q, j + 1)) {
    if (escaped(s, j)) continue;
    let k = j + 1;
    while (SPACE.test(s[k] || '')) k++;
    return s[k] === ')' ? k : -1;
  }
  return -1;
}

/* A rejected image can contain more image candidates. Remember nested paren matches (including
   unterminated opens) so those candidates don't each rescan the same malformed destination. */
function imageParenEnd(s: string, from: number, cache: Map<number, number>) {
  const known = cache.get(from);
  if (known !== undefined) return known;
  const open = [from], parens = /[()]/g;
  parens.lastIndex = from + 1;
  let m;
  while ((m = parens.exec(s))) {
    const i = m.index;
    if (escaped(s, i)) continue;
    if (m[0] === '(') {
      const end = cache.get(i);
      if (end === -1) break;
      if (end === undefined) open.push(i);
      else parens.lastIndex = end + 1;
    } else {
      cache.set(open.pop()!, i);
      if (!open.length) return i;
    }
  }
  for (const i of open) cache.set(i, -1);
  return -1;
}

function imageTokens(s: string, free: (start: number, end: number) => boolean,
                     visit: (start: number, end: number, pathStart: number, pathEnd: number, angle: boolean) => void) {
  let parens: Map<number, number> | undefined;
  for (let i = s.indexOf('!['); i >= 0; i = s.indexOf('![', i + 2)) {
    if (escaped(s, i) || !free(i, i + 2)) continue;
    let j = i + 2;
    for (; j < s.length; j++) {
      if (s[j] === ']' && !escaped(s, j)) break;
      if (s[j] === '[' && !escaped(s, j)) break;
    }
    if (s[j] !== ']' || s[j + 1] !== '(') continue;
    j += 2;
    while (SPACE.test(s[j] || '')) j++;
    const angle = s[j] === '<', a = j + Number(angle);
    let z = a, end = -1;
    if (angle) {
      j = a;
      for (; j < s.length; j++) if ((s[j] === '<' || s[j] === '>') && !escaped(s, j)) break;
      if (s[j] !== '>') continue;
      z = j++;
      while (SPACE.test(s[j] || '')) j++;
      end = s[j] === ')' ? j : j > z + 1 ? imageTitleEnd(s, j) : -1;
    } else {
      for (; j < s.length; j++) {
        const c = s[j];
        if (c === '(' && !escaped(s, j)) {
          j = imageParenEnd(s, j, parens ??= new Map());
          if (j < 0) break;
        } else if (c === ')' && !escaped(s, j)) { z = end = j; break; }
        else if ((c === '"' || c === "'") && j > a && SPACE.test(s[j - 1])) {
          const titleEnd = imageTitleEnd(s, j);
          if (titleEnd >= 0) { z = j; end = titleEnd; break; }
        }
      }
      while (z > a && SPACE.test(s[z - 1])) z--;
    }
    if (end < 0 || a === z || !free(i, end + 1)) continue;
    visit(i, end + 1, a, z, angle);
    i = end - 1;
  }
}

function imageDestination(s: string, a: number, z: number, angle: boolean) {
  // Only remove escapes for the active destination delimiters; the other backslashes may be path separators.
  return s.slice(a, z).replace(angle ? /(\\+)([<>])/g : /(\\+)([()])/g,
    (_, slashes: string, ch: string) => slashes.slice(slashes.length % 2) + ch);
}

/* Delimiter pairs enclose disjoint or nested intervals. Temporarily store their edges in the two
   already-claimed markup cells so applying all nested faces needs only one pass, not one per pair. */
const EMPHASIS_POP = FACES.length, EMPHASIS_PUSH = EMPHASIS_POP + 1;
function emphasize(s: string, cls: Uint8Array, off: number, base: number, free: (start: number, end: number) => boolean) {
  const markers = /(\*+|_+|~{2,})/g;
  let m, open: MdEmphasis[] | undefined, tops: Int32Array | undefined;
  let first = s.length, last = -1;
  while ((m = markers.exec(s))) {
    const i = m.index + (escaped(s, m.index) ? 1 : 0), end = markers.lastIndex, ch = m[0][0];
    if (i >= end || (ch === '~' && end - i !== 2) || !free(i, end)) continue;
    const before = s[i - 1], after = s[end], bw = !before || SPACE.test(before), aw = !after || SPACE.test(after);
    const beforePunct = PUNCT.test(before || ''), afterPunct = PUNCT.test(after || '');
    const left = !aw && (!afterPunct || bw || beforePunct), right = !bw && (!beforePunct || aw || afterPunct);
    const canOpen = left && (ch !== '_' || !right || beforePunct), canClose = right && (ch !== '_' || !left || afterPunct);
    const kind = ch === '*' ? 0 : ch === '_' ? 6 : 12, mod = (end - i) % 3;
    let start = i;
    if (canClose && open && tops) while (start < end && open.length) {
      // Bucket heads point to the newest active opener of each character, original length mod 3,
      // and canClose flag. Select the newest eligible head without stepping over ineligible runs.
      let match = 0;
      const count = ch === '~' ? 1 : 6;
      MD.stats.emphasisLookups += count;
      for (let k = 0; k < count; k++) {
        if (ch !== '~' && mod + k % 3 === 3 && (canOpen || k >= 3)) continue;
        if (tops[kind + k] > match) match = tops[kind + k];
      }
      if (!match) break;
      while (open.length > match) {
        const skipped = open.pop()!;
        tops[skipped.bucket] = skipped.prev;
      }
      const f = open[match - 1], w = end - start >= 2 && f.end - f.start >= 2 ? 2 : 1;
      const style = ch === '~' ? F.strike : w === 2 ? F.bold : F.italic;
      cls[off + f.end - 1] = EMPHASIS_PUSH + style;
      cls[off + start] = EMPHASIS_POP;
      if (w === 2) { cls[off + f.end - 2] = F.markup; cls[off + start + 1] = F.markup; }
      first = Math.min(first, f.end - 1);
      last = start;
      start += w; f.end -= w;
      if (f.end === f.start) { open.pop(); tops[f.bucket] = f.prev; }
    }
    if (canOpen && start < end) {
      open ??= []; tops ??= new Int32Array(13);
      const bucket = kind + (ch === '~' ? 0 : mod + (canClose ? 3 : 0));
      open.push({ start, end, bucket, prev: tops[bucket] });
      tops[bucket] = open.length;
    }
  }
  if (last < 0) return;
  MD.stats.emphasisPaint += last - first + 1;
  const styles: number[] = [];
  let bold = 0, italic = 0;
  for (let k = off + first; k <= off + last; k++) {
    const c = cls[k];
    if (c === EMPHASIS_POP) {
      const style = styles.pop();
      if (style === F.bold) bold--;
      if (style === F.italic) italic--;
      cls[k] = F.markup;
    } else if (c >= EMPHASIS_PUSH) {
      const style = c - EMPHASIS_PUSH;
      styles.push(style);
      if (style === F.bold) bold++;
      if (style === F.italic) italic++;
      cls[k] = F.markup;
    } else if (c === base && styles.length) {
      const inner = styles[styles.length - 1];
      cls[k] = inner !== F.strike && bold && italic ? F['bold-italic'] : inner;
    }
  }
}

/* Markdown retains its physical-row regexp and whitespace policy. Editable bounds require
   the same effective opener, closer and continuation in Babel's stricter reader. */
function addFenceCandidates(r: EdPhysicalText, pos: number, end: number, c: MdCandidates, bare?: number[]) {
  const { fenceCandidate } = globalThis.EdBabelCore, line = r.slice(pos, end);
  const f = fenceCandidate(line, pos, end + 1);
  if (f) c.markdown.push(f);
  // Babel also recognizes bare CR; Markdown uses the editor's LF-based physical rows.
  for (let from = 0;;) {
    const cr = line.indexOf('\r', from);
    if (cr >= 0 && (cr + 1 !== line.length || end === r.length)) bare?.push(pos + cr);
    const next = cr < 0 || cr + 1 === line.length && end < r.length ? end + 1 : pos + cr + 1;
    const candidate = cr < 0 && !from ? f : fenceCandidate(line.slice(from, cr < 0 ? line.length : cr), pos + from, next);
    if (candidate) c.babel.push(candidate);
    if (cr < 0) break;
    from = cr + 1;
  }
}
function fenceRows(r: EdPhysicalText, babel: boolean, end = r.length + 1): BabelFenceRows {
  return {
    end,
    read(pos) {
      const le = eol(r, pos), text = r.slice(pos, le), cr = babel ? text.indexOf('\r') : -1;
      return cr < 0 ? { text, next: le + 1 } : {
        text: text.slice(0, cr), next: cr + 1 === text.length && le < r.length ? le + 1 : pos + cr + 1,
      };
    },
    previous(pos) {
      if (!babel) return bol(r, pos - 1);
      let end = pos - 1;
      if (r.charCodeAt(end) === 10 && r.charCodeAt(end - 1) === 13) end--;
      const start = bol(r, end), cr = r.slice(start, end).lastIndexOf('\r');
      return cr < 0 ? start : start + cr + 1;
    },
  };
}
function fenceCandidates(r: EdText): MdCandidates {
  const c: MdCandidates = { markdown: [], babel: [] };
  // Rope searches find the candidate rows without flattening the buffer.
  let tick = r.indexOf('```'), tilde = r.indexOf('~~~');
  while (tick >= 0 || tilde >= 0) {
    const p = tick < 0 ? tilde : tilde < 0 ? tick : Math.min(tick, tilde);
    const end = eol(r, p);
    addFenceCandidates(r, bol(r, p), end, c);
    if (tick >= 0 && tick < end) tick = r.indexOf('```', end + 1);
    if (tilde >= 0 && tilde < end) tilde = r.indexOf('~~~', end + 1);
  }
  return c;
}
/* Sparse coordinate runs preserve the candidate/range data when an unchanged suffix moves. */
interface MdRun<T> { items: T[]; from: number; to: number; start: number; shift: number }
class MdIndex<T> {
  private runs: MdRun<T>[] = [];
  length = 0;
  private readonly key: (item: T) => number;
  private readonly move: (item: T, by: number) => T;
  constructor(key: (item: T) => number, move: (item: T, by: number) => T, items: T[]) {
    this.key = key;
    this.move = move;
    if (items.length) this.runs.push({ items, from: 0, to: items.length, start: 0, shift: 0 });
    this.length = items.length;
  }
  private runAt(index: number) {
    let lo = 0, hi = this.runs.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (this.runs[m].start <= index) lo = m + 1; else hi = m;
    }
    return lo - 1;
  }
  lowerBound(pos: number, key = this.key) {
    let lo = 0, hi = this.runs.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1, { items, to, shift } = this.runs[m];
      if (key(items[to - 1]) + shift < pos) lo = m + 1; else hi = m;
    }
    if (lo === this.runs.length) return this.length;
    const run = this.runs[lo];
    lo = run.from; hi = run.to;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (key(run.items[m]) + run.shift < pos) lo = m + 1; else hi = m;
    }
    return run.start + lo - run.from;
  }
  at(index: number): T | undefined {
    if (index < 0 || index >= this.length) return undefined;
    const { items, from, start, shift } = this.runs[this.runAt(index)], item = items[from + index - start];
    return shift ? this.move(item, shift) : item;
  }
  *from(index = 0) {
    if (index >= this.length) return;
    for (let n = this.runAt(index); n < this.runs.length; n++) {
      const { items, from, to, start, shift } = this.runs[n];
      for (let i = from + Math.max(0, index - start); i < to; i++) yield shift ? this.move(items[i], shift) : items[i];
    }
  }
  fork() {
    // replace() installs new runs and never mutates the arrays behind its input.
    const copy = new MdIndex(this.key, this.move, []);
    copy.runs = this.runs; copy.length = this.length;
    return copy;
  }
  replace(first: number, end: number, inserted: T[], shift: number) {
    if (first === end && !inserted.length && (!shift || end === this.length)) return;
    const next: MdRun<T>[] = [];
    let length = 0;
    function append(items: T[], from: number, to: number, shift: number) {
      if (from >= to) return;
      const last = next.at(-1);
      if (last && last.items === items && last.to === from && last.shift === shift) last.to = to;
      else next.push({ items, from, to, start: length, shift });
      length += to - from;
    }
    for (const run of this.runs) {
      if (run.start >= first) break;
      append(run.items, run.from, Math.min(run.to, run.from + first - run.start), run.shift);
    }
    append(inserted, 0, inserted.length, 0);
    for (let n = end === this.length ? this.runs.length : this.runAt(end); n < this.runs.length; n++) {
      const run = this.runs[n];
      append(run.items, run.from + Math.max(0, end - run.start), run.to, run.shift + shift);
    }
    this.runs = next;
    this.length = length;
  }
}
const candidatePos = (item: BabelFenceCandidate) => item.pos;
const openerPos = (item: BabelFenceRange) => item.opener.pos;
const afterFence = (item: BabelFenceRange) => item.closer?.next ?? item.limit;
function moveDelimiter<T extends BabelFenceCandidate>(item: T, by: number): T {
  return { ...item, pos: item.pos + by, next: item.next + by };
}
function moveFence({ opener, closer, limit }: BabelFenceRange, by: number): BabelFenceRange {
  return { opener: moveDelimiter(opener, by), closer: closer && moveDelimiter(closer, by), limit: limit + by };
}
function pairFences(candidates: MdIndex<BabelFenceCandidate>, from: number, r: EdText, re?: RegExp) {
  const parsed = globalThis.EdBabelCore.fenceDelimiters(candidates.from(candidates.lowerBound(from)), from, fenceRows(r, !re), re);
  return new MdIndex(openerPos, moveFence, parsed);
}
const crPos = (p: number) => p, moveCr = (p: number, by: number) => p + by;
function bareCarriageReturns(r: EdPhysicalText) {
  const bare: number[] = [];
  for (let p = r.indexOf('\r'); p >= 0; p = r.indexOf('\r', p + 1)) if (r.charCodeAt(p + 1) !== 10) bare.push(p);
  return new MdIndex(crPos, moveCr, bare);
}
function readFences(r: EdText, re: RegExp, mdFrom: number): MdFences {
  const c = fenceCandidates(r);
  const markdown = new MdIndex(candidatePos, moveDelimiter, c.markdown), babel = new MdIndex(candidatePos, moveDelimiter, c.babel);
  const ranges = pairFences(markdown, mdFrom, r, re);
  const babelFrom = mdFrom > r.length ? 0 : globalThis.EdBabelCore.frontMatterFrom(r);
  // LF-only, default grammar, common delimiter language: the two readers see
  // identical rows, prefixes and closer tails. A subsequent edit can make them
  // disagree, so give each its own mutable index over the immutable parse.
  const shared = ranges.length && mdFrom === babelFrom && re.source === DEFAULTS[FENCE_NAME] &&
    c.markdown.every(f => /^ {0,3}(?:```|~~~)/.test(f.line) && !/[^\S \t]/.test(f.line)) && r.indexOf('\r') < 0;
  const babelRanges = shared ? ranges.fork() : ranges.length ? pairFences(babel, babelFrom, r) : null;
  return { rope: r, len: r.length, re, markdown, babel, mdFrom, babelFrom, ranges, babelRanges };
}
function rebuildFences(b: MdFenceBuffer, re: RegExp) {
  MD.stats.fenceScans++;
  return b._mdf = { ver: b.ver, ...readFences(b.rope, re, frontMatterEnd(b) + 1) };
}
function fenceCache(b: MdFenceBuffer) {
  const re = fenceRegexp(b), c = b._mdf as MdFences | undefined;
  if (c && c.rope === b.rope && c.re === re) {
    if (c.ver === b.ver) return c;
    const log = b.log;
    if (log?.length && c.ver !== undefined && b.ver !== undefined && log.at(-1)!.v === b.ver) {
      const first = log.length - (b.ver - c.ver);
      if (first >= 0 && first < log.length && log[first].v === c.ver + 1) return updateFences(b, c, log, first);
    }
  }
  return rebuildFences(b, re);
}
function fenceIndex(b: MdFenceBuffer) {
  const positions: number[] = [];
  for (const { opener, closer } of fenceCache(b).ranges.from()) {
    positions.push(opener.pos);
    if (closer) positions.push(closer.pos);
  }
  return positions;
}
/* A lost container terminates a range without adding a fake closer. */
function fenceAt(ranges: MdIndex<BabelFenceRange> | null, ls: number) {
  if (!ranges) return null;
  const i = ranges.lowerBound(ls), next = ranges.at(i);
  if (next?.opener.pos === ls) return next;
  const previous = ranges.at(i - 1);
  return previous && (ls < previous.limit || previous.closer?.pos === ls) ? previous : null;
}
/* A 0-based line start is in a fenced body, not on either delimiter. */
function inFence(b: MdFenceBuffer, ls: number) {
  const f = fenceAt(fenceCache(b).ranges, ls);
  return !!f && f.opener.pos < ls && ls < f.limit;
}
/** Effective fence containing the line, including both delimiter lines. */
function fenceBounds(b: MdFenceBuffer, ls: number) {
  const r = b.rope, f = fenceAt(fenceCache(b).ranges, ls);
  return f && { start: f.opener.pos, end: f.closer ? f.closer.next - 1 : Math.min(r.length, f.limit - 1) };
}
function fenceGrammarLabel(f: BabelFenceDelimiter) {
  // Markdown grammar labels stop at punctuation such as the comma in rust,no_run.
  // Babel and editable bounds retain the complete language identifier.
  const lang = globalThis.EdBabelCore.fenceInfo(f.line, f).lang, end = lang.search(/[^\w+#.-]/);
  return end < 0 ? lang : lang.slice(0, end);
}
function agreedFenceBody(r: EdPhysicalText, md: BabelFenceRange | null, base: BabelFenceRange | null, cache: Pick<MdFences, 'bareCr'>): EdFenceBody | null {
  if (!md?.closer || !base?.closer) return null;
  const { opener: a, closer: z } = base, { opener: ma, closer: mz } = md;
  if (a.pos !== ma.pos || z.pos !== mz.pos || a.indent !== ma.indent || z.indent !== mz.indent
      || a.len !== ma.len || z.len !== mz.len || a.prefix !== ma.prefix || a.containers.length !== ma.containers.length
      || a.containers.some((container, i) => container !== ma.containers[i])) return null;
  const le = ma.next - 1, ce = mz.next - 1;
  if (a.pos + a.line.length !== physicalContentEnd(r, le) || z.pos + z.line.length !== physicalContentEnd(r, ce)) return null;
  // The projected rows are LF/CRLF rows. Babel would strip another prefix after a bare CR.
  if (a.prefix) {
    const bareCr = cache.bareCr ??= bareCarriageReturns(r);
    if ((bareCr.at(bareCr.lowerBound(le + 1)) ?? Infinity) < z.pos) return null;
  }
  const { fenceInfo, fenceBodySpan } = globalThis.EdBabelCore, { lang } = fenceInfo(a.line, a);
  if (!lang || lang === 'result') return null;
  return fenceBodySpan(r, a.pos, z.pos, le + 1, lang, a, z);
}
H.fenceBody = (b, pos, r = b.rope) => {
  if (!isMd(b) || pos < 0 || pos > r.length) return null;
  const cache = r === b.rope ? fenceCache(b) : readFences(r, fenceRegexp(b), readFrontMatterEnd(r) + 1);
  const { ranges, babelRanges } = cache;
  const ls = bol(r, pos), md = fenceAt(ranges, ls);
  if (!md?.closer || ls === md.limit) return null;
  const body = agreedFenceBody(r, md, fenceAt(babelRanges, md.opener.pos), cache);
  if (r === b.rope && (cache.lastBody?.ver !== b.ver || cache.lastBody.open !== md.opener.pos))
    cache.lastBody = { ver: b.ver, open: md.opener.pos, start: body?.start, end: body?.end };
  return body && pos <= (ls === body.open ? physicalContentEnd(r, body.start - 1) : body.end) ? body : null;
};
// A synchronous writer must not build the delimiter indexes or parse an
// info string to decide its authority. Consult only the published index
// and the last body classification from this revision; unknown is not prose.
H.plainWriteSurface = (b, p) => {
  if (!isMd(b) || !p) return true;
  const c = b._mdf as MdFences | undefined;
  if (!c || c.ver !== b.ver || c.rope !== b.rope) return undefined;
  const f = fenceAt(c.ranges, p);
  if (!f?.closer || p < f.opener.next || p >= f.closer.pos) return true;
  const body = c.lastBody;
  if (!body || body.ver !== b.ver || body.open !== f.opener.pos) return undefined;
  return body.start === undefined || p < body.start || p > body.end!;
};
/* The caller splices only inside PREV's body (including inserting its separator when adjacent).
   The unchanged prefix of the document proves container entry for both readers. */
H.fenceDraftBody = (b, prev, r, close, rows) => {
  if (!isMd(b) || close < prev.start || close > r.length || bol(r, close) !== close) return null;
  const c = fenceCache(b), md = fenceAt(c.ranges, prev.open), base = fenceAt(c.babelRanges, prev.open);
  const current = agreedFenceBody(b.rope, md, base, c);
  if (!current || current.open !== prev.open || current.close !== prev.close || current.start !== prev.start
      || current.end !== prev.end || current.openToken !== prev.openToken || current.openTokenEnd !== prev.openTokenEnd
      || current.closeToken !== prev.closeToken || current.closeTokenEnd !== prev.closeTokenEnd
      || current.lang !== prev.lang || current.prefix !== prev.prefix || current.minIndent !== prev.minIndent
      || current.quotePadding?.length !== prev.quotePadding?.length || current.quotePadding?.some((p, i) => p !== prev.quotePadding![i])
      || current.terminator !== prev.terminator) return null;
  const end = eol(r, close);
  if (r.slice(prev.open, prev.start - 1) !== md!.opener.line || r.slice(close, end) !== md!.closer!.line) return null;
  const { fenceDelimiters, hasFrontMatterOpener, hasFrontMatterCloser } = globalThis.EdBabelCore;
  // The draft contains only the fence window. If the published note has an
  // unclosed Babel header, any new closer must touch a dirty row after the opener.
  if (!c.babelFrom && hasFrontMatterOpener(b.rope)) {
    for (const { start, end } of rows) for (let p = start; p < end;) {
      const le = eol(r, p);
      if (hasFrontMatterCloser(r.slice(p, le))) return null;
      p = le + 1;
    }
  }
  const markdown = c.markdown.fork(), babel = c.babel.fork(), draft = { bareCr: c.bareCr?.fork() };
  patchCandidates(r, rows, markdown, babel, draft.bareCr);
  const pair = (index: MdIndex<BabelFenceCandidate>, old: BabelFenceRange, re?: RegExp) =>
    fenceDelimiters(index.from(index.lowerBound(prev.start)), prev.start, fenceRows(r, !re, end + 1), re, old.opener, {
      floor: prev.open, seed: [], validatedThrough: reuseFenceRows(old, rows),
      afterRange: () => true,
    })[0];
  const m = pair(markdown, md!, c.re);
  if (m?.closer?.pos !== close) return null;
  const a = pair(babel, base!);
  return a?.closer?.pos === close ? agreedFenceBody(r, m, a, draft) : null;
};
D('%markdown-fence-body-bounds', 'POS', 'The accessible code body at POS as (start . end), excluding fence lines and the final separator, or #f.', ([p]: SchemeValue[]) => {
  const b = cur(), at = L.S.int(p) - 1, f = H.fenceBody!(b, at), q = b.restriction;
  if (!f || (q && (f.open < q.s || physicalContentEnd(b.rope, eol(b.rope, f.close)) > q.e))) return false;
  return new L.Pair(f.start + 1, f.end + 1);
});
function headingLevel(b: EdBuffer, ls: number) {
  const r = b.rope;
  if (ls <= frontMatterEnd(b) || !isMd(b)) return 0;
  const line = r.slice(ls, Math.min(eol(r, ls), ls + 8)), m = /^#{1,6}(?=[ \t]|$)/.exec(line);
  return m && !inFence(b, ls) ? m[0].length : 0;
}
/* The edit notification names exactly one physical line. Its start may be inaccessible;
   classify that line without widening the buffer or accepting any other query position. */
D('md-valid-fold-header?', 'HEADER', 'During fold validation, is HEADER the notified Markdown heading or opening fence?', ([p]: SchemeValue[]) => {
  const b = cur(), ls = b._validatingFoldHeader;
  if (ls === undefined || p !== ls + 1) return false;
  if (b.rope.charCodeAt(ls) === 35) return headingLevel(b, ls) > 0;
  if (!isMd(b)) return false;
  const ranges = fenceCache(b).ranges;
  return ranges.at(ranges.lowerBound(ls))?.opener.pos === ls;
});
D('markdown-heading-level', 'POS', 'Level of the Markdown outline heading starting at POS, or 0. Ignores fenced code and front matter.', ([p]: SchemeValue[]) => {
  const b = cur(), at = L.S.int(p) - 1, r = b.rope;
  if (at < (b.restriction?.s ?? 0) || at >= (b.restriction?.e ?? r.length)
      || r.charCodeAt(at) !== 35 || (at > 0 && r.charCodeAt(at - 1) !== 10)) return 0;
  return headingLevel(b, at);
});
D('markdown-fence-bounds', 'POS', 'Accessible opening delimiter line start and closing newline (or point-max) of the Markdown fence at POS, as a pair; #f outside a fence or if the opener is inaccessible.', ([p]: SchemeValue[]) => {
  const b = cur(), at = L.S.int(p) - 1, lo = b.restriction?.s ?? 0, hi = b.restriction?.e ?? b.rope.length;
  if (at < lo || at > hi || !isMd(b)) return false;
  const f = fenceBounds(b, bol(b.rope, at));
  return f && f.start >= lo && f.start < hi ? new L.Pair(f.start + 1, Math.min(f.end, hi) + 1) : false;
});
function setextLevel(line: string, under: string | null, setext: RegExp, item: RegExp, fence: RegExp) {
  if (!under || !setext.test(under) || !/\S/.test(line) || item.test(line) || /^\s*[>|#]/.test(line)
      || HR_RE.test(line) || fence.test(line) || setext.test(line)) return 0;
  return under[0] === '=' ? 1 : 2;
}
/* The level of a title line (not a Setext underline), outside fenced code.
   Callers skip front matter using the metadata boundary appropriate to the lookup. */
function headingOnLine(b: MdFenceBuffer, ls: number, le: number, line: string) {
  const q = b.restriction;
  if (q && (ls < q.s || le > q.e)) return 0;
  const atx = /^ {0,3}(#{1,6})[ \t]+/.exec(line);
  const next = le + 1, r = b.rope;
  const level = atx ? atx[1].length : next < r.length && (!q || next < q.e && eol(r, next) <= q.e)
    ? setextLevel(line, r.slice(next, eol(r, next)), rx('notes-md-setext-regexp'), rx('notes-list-item-regexp'), fenceRegexp(b)) : 0;
  return level && !inFence(b, ls) ? level : 0;
}
function headingIdPosition(b: MdFenceBuffer, start: number, id: string) {
  const r = b.rope, q = b.restriction;
  for (let at = r.indexOf(id, Math.max(start, q?.s ?? 0)); at >= 0 && at < (q?.e ?? r.length);) {
    const ls = bol(r, at), le = eol(r, at), line = r.slice(ls, le);
    if (headingIdentifier(line) === id && headingOnLine(b, ls, le, line)) return ls;
    at = r.indexOf(id, le + 1);
  }
  return -1;
}
/* Markdown displays front matter only with --- as the closer, within the first 200 lines. */
function readFrontMatterEnd(r: EdText) {
  if (!/^---[ \t]*(\r?\n|$)/.test(r.slice(0, 8))) return -1;
  let ls = eol(r, 0) + 1;
  for (let i = 0; i < 200 && ls < r.length; i++) {
    const le = eol(r, ls);
    if (/^---[ \t]*\r?$/.test(r.slice(ls, le))) return le;
    ls = le + 1;
  }
  return r.length;
}
function frontMatterEnd(b: MdFenceBuffer) {
  const c = b._mdfm as MdFrontMatter | undefined;
  if (c && c.rope === b.rope && c.ver === b.ver) return c.end;
  const end = readFrontMatterEnd(b.rope);
  b._mdfm = { rope: b.rope, ver: b.ver, end };
  return end;
}
function sameContainers(a: BabelFenceContainer[], b: BabelFenceContainer[]) {
  return a.length === b.length && a.every((container, i) => container === b[i]);
}
/* Gaps between dirty rows were already validated for this exact opener
   (including its container stack). Never skip the former loss/closer row. */
function reuseFenceRows(range: BabelFenceRange, changes: readonly EdChangedSpan[]) {
  let i = 0, delta = 0;
  return (open: BabelFenceDelimiter, check: number) => {
    if (open !== range.opener) return check;
    while (i < changes.length && changes[i].end <= check) {
      const row = changes[i++];
      delta = row.end - row.oldEnd;
    }
    if (check - delta < open.next || check >= (changes[i]?.start ?? Infinity)) return check;
    return Math.min(changes[i]?.start ?? Infinity, range.limit + delta);
  };
}
function repairPairs(old: MdIndex<BabelFenceRange>, candidates: MdIndex<BabelFenceCandidate>, r: EdText,
    start: number, oldStart: number, rows: EdChangedSpan[], re?: RegExp) {
  const dirty = rows[0].start, last = rows.at(-1)!;
  const suffix = last.end, shift = last.end - last.oldEnd, sameEnvelope = start === oldStart;
  const from = sameEnvelope ? Math.max(start, dirty) : start;
  /* A changed front matter boundary resets the prefix proof. Otherwise, a container
     lost on the first edited row can now continue, but a preceding closer is final. */
  let first = sameEnvelope ? old.lowerBound(from, afterFence) : 0;
  if (sameEnvelope && old.at(first)?.closer?.next === from) first++;
  const candidate = candidates.lowerBound(from);
  if (first === old.length && candidate === candidates.length) return;
  const affected = old.at(first), prev = old.at(first - 1);
  const initial = sameEnvelope && affected && affected.opener.pos < from ? affected.opener : undefined;
  let reuse = old.length;
  const parsed = globalThis.EdBabelCore.fenceDelimiters(candidates.from(candidate), from, fenceRows(r, !re), re, initial, {
    floor: prev ? afterFence(prev) : start,
    seed: prev?.opener.containers ?? [],
    validatedThrough: initial ? reuseFenceRows(affected!, rows) : undefined,
    afterRange(floor, seed) {
      if (floor < suffix) return false;
      const oldFloor = floor - shift, i = old.lowerBound(oldFloor, afterFence), range = old.at(i);
      // The parser is outside a fence in both revisions, with exactly the same inherited state.
      if (!range || i < first || afterFence(range) !== oldFloor || !sameContainers(seed, range.opener.containers)) return false;
      reuse = i + 1;
      return true;
    },
    beforeOpener(open) {
      if (open.pos < suffix) return false;
      const oldPos = open.pos - shift, i = old.lowerBound(oldPos), range = old.at(i);
      // Same unchanged delimiter and entered container stack imply identical parsing from its body on.
      if (!range || i < first || range.opener.pos !== oldPos || range.opener.indent !== open.indent
          || !sameContainers(open.containers, range.opener.containers)) return false;
      reuse = i;
      return true;
    },
  });
  old.replace(first, reuse, parsed, shift);
}
function patchCandidates(r: EdPhysicalText, rows: EdChangedSpan[], markdown: MdIndex<BabelFenceCandidate>,
    babel: MdIndex<BabelFenceCandidate>, bareCr?: MdIndex<number>) {
  for (const { start, end, oldStart, oldEnd } of rows) {
    const touched: MdCandidates = { markdown: [], babel: [] }, bare: number[] | undefined = bareCr ? [] : undefined;
    for (let pos = start; pos < end;) {
      const le = eol(r, pos);
      addFenceCandidates(r, pos, le, touched, bare);
      pos = le + 1;
    }
    // Earlier runs have already moved this interval into its final start.
    const beforeEnd = start + oldEnd - oldStart, shift = end - beforeEnd;
    markdown.replace(markdown.lowerBound(start), markdown.lowerBound(beforeEnd), touched.markdown, shift);
    babel.replace(babel.lowerBound(start), babel.lowerBound(beforeEnd), touched.babel, shift);
    if (bareCr) bareCr.replace(bareCr.lowerBound(start), bareCr.lowerBound(beforeEnd), bare!, shift);
  }
}
function updateFences(b: MdFenceBuffer, c: MdFences, edits: readonly (EdLogEntry | EdAppliedOp)[], first = 0) {
  const spans = Ed.textChanges(edits, first), r = b.rope, len = r.length;
  if (!spans.length) { c.ver = b.ver; return c; }
  const prefix = spans[0].start;
  // A full replacement has no surviving rows to validate.
  if (spans.length === 1 && !prefix && spans[0].end === len) return rebuildFences(b, c.re);
  const rows = Ed.changedRows(r, spans), { markdown, babel, bareCr } = c;
  patchCandidates(r, rows, markdown, babel, bareCr);
  // An unclosed header masks the whole note; unlike a proven closer, its end is not reusable.
  if (c.mdFrom > 0 && c.mdFrom <= c.len && prefix >= c.mdFrom)
    b._mdfm = { rope: r, ver: b.ver, end: c.mdFrom - 1 };
  const mdFrom = frontMatterEnd(b) + 1;
  const babelFrom = mdFrom > len ? 0 : c.babelFrom > 0 && prefix > c.babelFrom
    ? c.babelFrom : globalThis.EdBabelCore.frontMatterFrom(r);
  repairPairs(c.ranges, markdown, r, mdFrom, c.mdFrom, rows, c.re);
  if (!c.ranges.length) c.babelRanges = null;
  else if (!c.babelRanges) c.babelRanges = pairFences(babel, babelFrom, r);
  else repairPairs(c.babelRanges, babel, r, babelFrom, c.babelFrom, rows);
  c.mdFrom = mdFrom; c.babelFrom = babelFrom; c.len = len; c.ver = b.ver;
  MD.stats.fenceUpdates++;
  return c;
}
const prevEdited = H.edited;
H.edited = (b, ed, batch) => {
  MD.gen++;
  // Normal edits may interleave with edits made by Scheme change hooks. Consume the contiguous
  // log lazily up to the revision a reader actually asks for. Atomic publishers supply their
  // own sequence so even a batch larger than the retained log can be incrementally repaired.
  if ((batch || ed && b.log.at(-1) !== ed) && isMd(b)) {
    const c = b._mdf as MdFences | undefined;
    if (c && c.rope === b.rope && c.re === fenceRegexp(b)) {
      if (batch?.ver === b.ver && c.ver === batch.ver - batch.ops.length) updateFences(b, c, batch.ops);
      else if (ed?.v === b.ver && c.ver === ed.v - 1) updateFences(b, c, [ed]);
    }
  }
  prevEdited?.(b, ed, batch);
};

const grammarFaces = ['kw', 'fn', 'st', 'dc', 'cm', 'co', 'nu', 'ty', 'bi', 'pr', 'pa'];
const grammarClass = new Map(grammarFaces.map((face, i) => [face, FACES.length + i]));
FACES.push(...grammarFaces.map(face => 'markdown-code-block ' + face));
function highlightCode(b: EdBuffer, from: number, to: number, cls: Uint8Array, budget?: EdLexBudget) {
  const syn = Ed.syntax;
  if (!syn) return;
  // Coloring follows Markdown even while the closing delimiter is being typed. It grants no write access.
  const r = b.rope, { ranges } = fenceCache(b), i = ranges.lowerBound(from);
  const { fenceContentEnd, fenceLinePrefix } = globalThis.EdBabelCore;
  for (const { opener, limit } of ranges.from(Math.max(0, i - 1))) {
    if (opener.pos >= to) break;
    if (limit <= from) continue;
    const start = opener.next, end = limit > r.length ? r.length : fenceContentEnd(r, start, limit);
    if (start >= to || end <= Math.max(start, from)) continue;
    if (budget && opener.line.length + end - start > budget.remaining) continue;
    const lang = fenceGrammarLabel(opener);
    if (!lang || lang === 'result') continue;
    if (budget) budget.remaining -= opener.line.length + end - start;
    // Clip only the painting, not the lexer's input. Strings and comments can begin above the window.
    let spans: { physical: number; logical: number; length: number }[] | undefined;
    const project = opener.prefix ? () => {
      spans = [];
      const code: string[] = [];
      let offset = 0;
      for (let p = start; p < end;) {
        const next = Math.min(eol(r, p) + 1, end), row = r.slice(p, next);
        const omit = fenceLinePrefix(row, opener.prefix, 0, opener.quotePadding)!;
        const s = Math.max(p + omit, from), e = Math.min(next, to);
        if (s < e) spans.push({ physical: s - from, logical: offset + s - p - omit, length: e - s });
        offset += row.length - omit;
        code.push(row.slice(omit));
        p = next;
      }
      const last = spans[spans.length - 1];
      return { text: code.join(''), from: spans[0]?.logical ?? 0, to: last ? last.logical + last.length : 0 };
    } : undefined;
    const x = syn.blockClasses(b, lang, start, end, from, to, project);
    if (!x) continue;
    const map = x.names.map(name => grammarClass.get(name) || F['code-block']);
    if (spans) {
      const base = spans[0].logical;
      for (const { physical, logical, length } of spans)
        for (let k = 0; k < length; k++) if (x.cls[logical - base + k] && cls[physical + k] === F['code-block']) cls[physical + k] = map[x.cls[logical - base + k]];
    } else {
      const at = Math.max(from, start) - from;
      for (let k = 0; k < x.cls.length; k++) if (x.cls[k] && cls[at + k] === F['code-block']) cls[at + k] = map[x.cls[k]];
    }
  }
}
/* ---------- the lexer ---------- */
type MdLexBudget = EdLexBudget & { incomplete: boolean };
const indexedBol = (r: Rope, p: number) => r.lineStart(r.lineOf(p));
const indexedEol = (r: Rope, p: number) => {
  const ln = r.lineOf(p);
  return ln <= r.newlines() ? r.lineStart(ln + 1) - 1 : r.length;
};
function lexMdSeg(b: EdBuffer, from: number, to: number, seg: string, ptLine: number, query?: MdLinkQuery, images?: MdImage[],
                  budget?: MdLexBudget) {
  const n = seg.length, cls = new Uint8Array(n), r = b.rope, kw = taskKeywords();
  const folds = !budget && !images && b.folds && b.folds.length ? b.folds : null;
  const { ranges, re: FENCE } = fenceCache(b), fm = frontMatterEnd(b), refs: MdRef[] = [];
  const WIKI = rx('notes-wiki-link-regexp', 'g'), REF = rx('notes-block-ref-regexp', 'g'), INLINE = rx('notes-inline-link-regexp', 'g');
  const ANCHOR = rx('notes-anchor-regexp'), FIELD = rx('notes-field-regexp');
  const COMMENT = commentRegexp(b), HEAD = rx('notes-md-heading-regexp'), SETEXT = rx('notes-md-setext-regexp'), ITEM = rx('notes-list-item-regexp'), TAG = rx('notes-inline-tag-regexp', 'g');
  if (!images) { MD.stats.lexed += n; MD.stats.lexCalls++; }
  const fill = (a: number, z: number, c: number) => { for (let k = a; k < z; k++) cls[k] = c; };
  const link = query && ((kind: MdLink['kind'], target: string, s: number, e: number) => {
    if (s <= query.pos && query.pos < e) query.hit = { kind, target, s, e };
  });
  /* Inline markup over the segment range A..Z of LINE (which starts at LS), on top of BASE. */
  const inline = (line: string, ls: number, a: number, z: number, base: number) => {
    if (z <= a) return;
    fill(a, z, base);
    const s = line.slice(a - ls, z - ls), off = a, bp = from + a;
    let m;
    const free = (i: number, j: number) => { for (let k = i; k < j; k++) if (cls[off + k] !== base) return false; return true; };
    codeSpans(s, (i, end, j, close) => {
      fill(off + i, off + end, F.markup); fill(off + end, off + j, F.code); fill(off + j, off + close, F.markup);
    });
    if (s.includes('![')) imageTokens(s, free, (i, end, a, z, angle) => {
      fill(off + i, off + end, F.image);
      if (images) images.push({ s: bp + i, e: bp + end, path: imageDestination(s, a, z, angle) });
    });
    if (images) {
      return;
    }
    WIKI.lastIndex = 0;
    while ((m = WIKI.exec(s))) {
      const i = m.index, e = i + m[0].length; if (escaped(s, i) || !free(i, e)) continue;
      fill(off + i, off + i + 2, F.markup);
      const t = m[1].length; fill(off + i + 2, off + i + 2 + t, F['wiki-link']);
      let k = i + 2 + t;
      if (m[2] !== undefined) { cls[off + k] = F.markup; fill(off + k + 1, off + k + 1 + m[2].length, F['wiki-link']); k += 1 + m[2].length; }
      fill(off + k, off + e, F.markup);
      link?.('wiki', m[1].trim(), bp + i, bp + e);
    }
    INLINE.lastIndex = 0;
    while ((m = INLINE.exec(s))) {
      const i = m.index, e = i + m[0].length, u = i + 1 + m[1].length;
      if (escaped(s, i) || !free(i, i + 1) || !free(u, e)) continue;
      cls[off + i] = F.markup;
      for (let k = i + 1; k < u; k++) if (cls[off + k] === base) cls[off + k] = F.link;
      fill(off + u, off + u + 2, F.markup); fill(off + u + 2, off + e - 1, F.url); cls[off + e - 1] = F.markup;
      link?.('inline', m[2], bp + i, bp + e);
    }
    REF.lastIndex = 0;
    while ((m = REF.exec(s))) {
      const i = m.index, e = i + m[0].length; if (escaped(s, i) || !free(i, e)) continue;
      const raw = ls + from === ptLine;
      fill(off + i, off + e, raw ? F['block-ref'] : F['block-ref-display']);
      if (!raw) refs.push({ s: bp + i, e: bp + e, addr: m[1].trim() });
      link?.('ref', m[1].trim(), bp + i, bp + e);
    }
    const ang = /<((?:https?|mailto|ftp):[^<>\s]+)>/g;
    while ((m = ang.exec(s))) {
      const i = m.index, e = i + m[0].length;
      if (escaped(s, i) || !free(i, e)) continue;
      fill(off + i, off + e, F.url);
      link?.('url', m[1], bp + i, bp + e);
    }
    const url = /\bhttps?:\/\/[^\s<>\[\]()|]+/g;
    while ((m = url.exec(s))) {
      const i = m.index, target = m[0].replace(/(?<![.,:;!?])[.,:;!?]+$/, ''), e = i + target.length;
      if (target.endsWith('://') || !free(i, e)) continue;
      fill(off + i, off + e, F.url);
      link?.('url', target, bp + i, bp + e);
    }
    const an = ANCHOR.exec(s);
    if (an) { const i = an.index + an[0].indexOf('^'); if (free(i, i + 1 + an[1].length)) fill(off + i, off + i + 1 + an[1].length, F.anchor); }
    TAG.lastIndex = 0;
    while ((m = TAG.exec(s))) { const i = m.index + m[0].indexOf('#'); if (free(i, i + 1 + m[1].length)) fill(off + i, off + i + 1 + m[1].length, F.tag); }
    emphasize(s, cls, off, base, free);
  };
  /* The line after LE (a segment offset) may hold a Setext underline. Context
     reads in a projected view are bounded, including look-behind in tables. */
  const readContext = (s: number, e: number) => {
    if (!budget) return r.slice(s, e);
    if (e - s > budget.remaining) { budget.incomplete = true; return ''; }
    budget.remaining -= e - s;
    return r.slice(s, e);
  };
  const rowStart = budget ? indexedBol : bol, rowEnd = budget ? indexedEol : eol;
  const nextLine = (le: number) => { const p = from + le + 1; if (p >= r.length) return null; return readContext(p, rowEnd(r, p)); };
  const prevLine = (ls: number) => { const p = from + ls; if (p === 0) return null; return readContext(rowStart(r, p - 1), p - 1); };
  const setextOf = (line: string, under: string | null) => setextLevel(line, under, SETEXT, ITEM, FENCE);
  const pipeRow = (line: string) => tablePipe(line) >= 0 && !HEAD.test(line) && !ITEM.test(line) && !/^\s*>/.test(line) && !FENCE.test(line);
  /* Recover context past the viewport or a fold. Cache it for all visited positions, so another
     viewport starting in the same pipe-row run can stop as soon as it meets a known prefix. */
  let tableRows: Map<number, boolean> | undefined;
  const tableBefore = (pos: number) => {
    if (!tableRows) {
      let c = tableContexts.get(b);
      if (!c || c.ver !== b.ver || c.head !== HEAD || c.item !== ITEM || c.fence !== FENCE) {
        tableContexts.set(b, c = { ver: b.ver, head: HEAD, item: ITEM, fence: FENCE, rows: new Map() });
      }
      tableRows = c.rows;
    }
    let body = tableRows.get(pos);
    if (body !== undefined) return body;
    const visited: number[] = [];
    for (let p = pos; p > 0; ) {
      visited.push(p);
      const end = p - 1; p = rowStart(r, end);
      const line = readContext(p, end);
      MD.stats.tableRows++;
      if (!pipeRow(line)) break;
      if (TABLE_DELIM_RE.test(line)) {
        if (p > 0) { MD.stats.tableRows++; body = pipeRow(readContext(rowStart(r, p - 1), p - 1)); }
        break;
      }
      body = tableRows.get(p);
      if (body !== undefined) break;
    }
    body ??= false;
    if (!budget?.incomplete) for (const p of visited) tableRows.set(p, body);
    return body;
  };
  let inTable: 'header' | 'body' | false | undefined;
  const lexLine = (line: string, ls: number, le: number) => {
    const bp = from + ls;
    const previousTable = inTable;
    inTable = false;
    if (fm >= 0 && bp <= fm) { fill(ls, le, F['front-matter']); return; }
    const row = ls === 0 ? rowStart(r, bp) : bp, fence = fenceAt(ranges, row);
    if (fence) {
      const delimiter = fence.opener.pos === row ? fence.opener : fence.closer?.pos === row ? fence.closer : null;
      const prefix = delimiter ? delimiter.line : !fence.opener.prefix ? '' :
        !budget && (row < bp || le === n) ? r.slice(row, eol(r, bp)) : line;
      const omit = delimiter ? delimiter.indent
        : globalThis.EdBabelCore.fenceLinePrefix(prefix, fence.opener.prefix, 0, fence.opener.quotePadding) ?? 0;
      for (let k = Math.max(0, bp - row); k < omit && row + k < from + le; k++)
        if (prefix[k] !== ' ' && prefix[k] !== '\t') cls[row - from + k] = F.markup;
      fill(Math.max(ls, row + omit - from), le, delimiter ? F.fence : F['code-block']);
      return;
    }
    let m;
    if ((m = COMMENT?.exec(line))) {
      fill(ls, le, F.hidden);
      for (const shown of row === ptLine ? [[0, line.length]] : m.indices!.slice(1)) if (shown) fill(ls + shown[0], ls + shown[1], F.markup);
      return;
    }
    if ((m = HEAD.exec(line))) {
      const level = m[1].length, base = F['heading-' + level];
      fill(ls, ls + level, F.markup);
      let k = level; while (line[k] === ' ' || line[k] === '\t') k++;
      let b0 = base;
      const w = keywordAt(line, k, kw);
      if (w) { fill(ls + k, ls + k + w.length, taskFace(w, kw)); k += w.length; while (line[k] === ' ') k++; if (kw.done.includes(w)) b0 = F['task-done-text']; }
      const close = CLOSE_HEADING.exec(line);
      inline(line, ls, ls + k, close ? ls + close.index : le, b0);
      if (close) fill(ls + close.index + close[0].indexOf('#'), le, F.markup);
      return;
    }
    const following = nextLine(le);
    const level = setextOf(line, following);
    if (level) { inline(line, ls, ls, le, F['heading-' + level]); return; }
    if (SETEXT.test(line) && line.length) { const pl = prevLine(ls); if (pl !== null && setextOf(pl, line)) { fill(ls, le, F.markup); return; } }
    if (HR_RE.test(line)) { fill(ls, le, F.hr); return; }
    if (/^\s*>/.test(line)) { const k = line.indexOf('>') + 1; fill(ls, ls + k, F.markup); inline(line, ls, ls + k, le, F.quote); return; }
    if (pipeRow(line)) {
      const delimiter = TABLE_DELIM_RE.test(line);
      const header = !delimiter && following !== null && tablePipe(following) >= 0 && TABLE_DELIM_RE.test(following);
      const startsBody = delimiter && (previousTable === 'header' || (previousTable === undefined && pipeRow(prevLine(ls) || '')));
      const body = startsBody || previousTable === 'body' || (previousTable === undefined && tableBefore(bp));
      inTable = body ? 'body' : header ? 'header' : false;
      if (inTable || /^\s*\|/.test(line)) {
        if (startsBody || (delimiter && !body)) fill(ls, le, F['table-delimiter']);
        else {
          inline(line, ls, ls, le, F.table);
          for (let i = tablePipe(line); i >= 0; i = tablePipe(line, i + 1)) if (cls[ls + i] === F.table) cls[ls + i] = F.markup;
        }
        return;
      }
    }
    if ((m = ITEM.exec(line))) {
      const bs = ls + m[1].length, be = bs + m[2].length;
      fill(ls, bs, 0); fill(bs, be, F.list);
      let k = m[0].length - m[3].length;
      const cb = CHECKBOX.exec(line.slice(k));
      if (cb) { fill(ls + k, ls + k + 3, cb[1] === ' ' ? F.checkbox : F['checkbox-done']); k += cb[0].length; }
      let base = 0;
      const w = keywordAt(line, k, kw);
      if (w) { fill(ls + k, ls + k + w.length, taskFace(w, kw)); k += w.length; while (line[k] === ' ') k++; if (kw.done.includes(w)) base = F['task-done-text']; }
      const fd = FIELD.exec(line);
      if (fd && !w) { const ks = line.indexOf(fd[1], k); if (ks >= 0) { fill(ls + ks, ls + ks + fd[1].length, F['field-key']); fill(ls + ks + fd[1].length, ls + ks + fd[1].length + 2, F.markup); k = ks + fd[1].length + 2; } }
      inline(line, ls, ls + k, le, base); return;
    }
    if ((m = FIELD.exec(line))) { const ks = line.indexOf(m[1]); fill(ls, ls + ks, 0); fill(ls + ks, ls + ks + m[1].length, F['field-key']); fill(ls + ks + m[1].length, ls + ks + m[1].length + 2, F.markup); inline(line, ls, ls + ks + m[1].length + 2, le, 0); return; }
    inline(line, ls, ls, le, 0);
  };
  let ls = 0;
  while (ls < n) {
    if (folds) { const f = Ed.foldAt(folds, from + ls); if (f) { ls = f.e + 1 - from; inTable = undefined; continue; } }
    let le = seg.indexOf('\n', ls); if (le < 0) le = n;
    lexLine(seg.slice(ls, le), ls, le);
    ls = le + 1;
  }
  return { cls, refs };
}
/* Zero-based absolute bounds for the image commands. Markdown buffers use exactly the font-lock
   context (without viewport folds); other modes still accept Markdown image syntax. */
function imagesInLine(b: EdBuffer, line: string, ls: number): MdImage[] {
  const images: MdImage[] = [];
  if (isMd(b)) lexMdSeg(b, ls, ls + line.length, line, ls, undefined, images);
  else {
    const codes: number[] = [];
    codeSpans(line, (start, _openEnd, _close, end) => codes.push(start, end));
    let k = 0;
    const free = (i: number, end: number) => {
      while (i >= codes[k + 1]) k += 2;
      return k >= codes.length || end <= codes[k];
    };
    if (line.includes('![')) imageTokens(line, free, (i, end, a, z, angle) => images.push({ s: ls + i, e: ls + end, path: imageDestination(line, a, z, angle) }));
  }
  return images;
}
const prevLexSeg = H.lexSeg;
H.lexSeg = (b, from, to, seg, budget) => {
  if (!isMd(b)) return prevLexSeg ? prevLexSeg(b, from, to, seg, budget) : null;
  const r = b.rope, ptl = (budget ? indexedBol : bol)(r, b.pt), fv = b._foldVer || 0, kw = L.get('notes-task-keywords'), comment = commentRegexp(b), c = b._mlx as MdLex | undefined;
  if (budget) {
    if (c && c.ver === b.ver && c.fv === fv && c.ptl === ptl && !b.folds?.length && c.kw === kw && c.comment === comment && from >= c.from && to <= c.to &&
        indexedBol(r, c.from) === c.from && (c.to === r.length || r.charCodeAt(c.to - 1) === 10))
      return { cls: c.cls.subarray(from - c.from, to - c.from), names: FACES };
    // Inline markup takes complete physical rows (including tokens straddling a seam).
    // Use the sparse fence catalogue if warm, but do not build it by walking a big owner.
    const a = indexedBol(r, from), z = Math.min(r.length, indexedEol(r, to - 1) + 1);
    const index = b._mdf as MdFences | undefined;
    const cold = index?.rope !== r || index.ver !== b.ver || index.re !== fenceRegexp(b);
    const cost = Math.max(0, z - a - seg.length) + (cold ? r.length : 0);
    if (cost > budget.remaining) return null;
    const local = { remaining: budget.remaining - cost, incomplete: false };
    const { cls } = lexMdSeg(b, a, z, a === from && z === to ? seg : r.slice(a, z), ptl, undefined, undefined, local);
    if (!local.incomplete) highlightCode(b, a, z, cls, local);
    budget.remaining = local.remaining;
    return local.incomplete ? null : { cls: cls.subarray(from - a, to - a), names: FACES };
  }
  if (c && c.ver === b.ver && c.from === from && c.to === to && c.fv === fv && c.ptl === ptl && c.kw === kw && c.comment === comment) return c;
  // Apply the body grammar once per intersecting block, independent of the viewport's first line.
  const { cls, refs } = lexMdSeg(b, from, to, seg as string, ptl);
  highlightCode(b, from, to, cls);
  return b._mlx = { ver: b.ver, from, to, fv, ptl, kw, comment, cls, names: FACES, refs };
};
/* The face of the character at buffer position P (0-based), lexing its line with the buffer's context. */
function faceAt(b: EdBuffer, p: number) {
  const r = b.rope; if (p < 0 || p >= r.length) return '';
  const ls = bol(r, p), le = Math.min(r.length, eol(r, p) + 1);
  const { cls } = lexMdSeg(b, ls, le, r.slice(ls, le), bol(r, b.pt));
  return FACES[cls[p - ls]] || '';
}

/* ---------- pages, addresses and references ---------- */
const stripExt = (s: string) => s.replace(/^.*\//, '').replace(/\.[^.]+$/, '');
function pageName(b: EdBuffer) {
  const v = Ed.localValue(b, 'page-name');
  if (typeof v === 'string' && v) return v;
  return stripExt(b.file || b.name);
}
function findPage(name: SchemeValue) { name = String(name).trim().toLowerCase(); return mdBuffers().find(b => pageName(b).toLowerCase() === name) || null; }
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/* Resolve a persistent owner anchor first, then a literal ^LABEL in the text. */
function anchorPos(b: EdBuffer, label: string) {
  const anchors = b.meta && Array.isArray(b.meta.anchors) ? b.meta.anchors : H.localAnchors?.(b) ?? [];
  for (const a of anchors) if (a && a.label === label && typeof a.pos === 'number') return Math.min(a.pos, b.rope.length);
  const m = new RegExp('(?:^|[ \\t])\\^' + esc(label) + '[ \\t]*$', 'm').exec(b.text);
  return m ? bol(b.rope, m.index + m[0].length - 1) : null;
}
/* The text of the block at POS in B, as resolveRef in app.js shows it: the rest of the line, its bullet or
   hashes dropped, at most 90 characters, the page name when the line is blank. */
function blockText(b: EdBuffer, pos: number) {
  const r = b.rope, p = Math.min(pos, r.length), le = eol(r, p), ls = bol(r, p);
  let text = (r.slice(p, le).trim() || r.slice(ls, le).trim()).replace(/^([-*+]|\d+\.)\s+|^#+\s+/, '');
  return text.length > 90 ? text.slice(0, 88) + '…' : text || pageName(b);
}
const pagesAlist = () => listOf(mdBuffers().map(b => new L.Pair(pageName(b), b.text)));
/* Resolve ADDR over the open pages: {b, pos} or null. Addresses: Name#anchor, ^anchor, Name › Heading ¶N "quote", Name. */
function resolveLocal(addr: string): MdHit | null {
  let m;
  if ((m = /^([^#›]+)#\^?([\w-]+)$/.exec(addr))) { const b = findPage(m[1]); if (b) { const p = anchorPos(b, m[2]); if (p !== null) return { b, pos: p }; } return null; }
  if ((m = /^\^([\w-]+)$/.exec(addr))) { for (const b of mdBuffers()) { const p = anchorPos(b, m[1]); if (p !== null) return { b, pos: p }; } return null; }
  if (/›|¶|"/.test(addr)) {
    const r = L.call('resolve-address', [addr, pagesAlist()]);
    if (r instanceof L.Pair) { const b = findPage(r.car); if (b) return { b, pos: Math.min(num(r.cdr), b.rope.length) }; }
    return null;
  }
  const b = findPage(addr);
  return b ? { b, pos: 0 } : null;
}
/* The record of a note in the server's index, as an object, or null. */
function indexRecord(name: string) {
  if (!L.fnOrNull(intern('notes-file')) || !L.fnOrNull(intern('image-server?'))) return null;
  let v; try { if (!truthy(L.call('image-server?', []))) return null; v = L.call('notes-file', [name]); } catch (e) { return null; }
  if (!v || v === false) return null;
  const o: Record<string, SchemeValue> = {}; for (const p of arr(v)) if (p instanceof L.Pair) o[p.car instanceof Sym ? p.car.name : String(p.car)] = p.cdr;
  return o;
}
/* The text shown for ((ADDR)): open pages, a local corpus, the frame callback, or the server's index. */
function resolveRef(addr: string, fresh = false) {
  addr = String(addr).trim();
  const key = addr, gen = MD.gen + ':' + String(L.get('notes-generation') ?? ''), c = MD.rcache.get(key);
  if (!fresh && c && c.gen === gen) return c.text;
  let text: string | null = null;
  const hit = resolveLocal(addr);
  if (hit) text = blockText(hit.b, hit.pos);
  if (text === null && L.fnOrNull(intern('%local-notes-reference'))) {
    const hit = L.call('%local-notes-reference', [addr, fresh]);
    if (Array.isArray(hit) && typeof hit[2] === 'string') text = hit[2];
  }
  if (text === null) {
    const fn = L.get('resolve-ref-function');
    if (typeof fn === 'function') { try { const v = L.apply(fn, [addr]); if (typeof v === 'string') text = v; } catch (e) { Ed.reportError(e); } }
  }
  if (text === null) {
    const name = addr.split(/›|#/)[0].trim(), rec = indexRecord(name);
    if (rec) {
      const title = typeof rec.title === 'string' ? rec.title : name, body = typeof rec.body === 'string' ? rec.body : '';
      if (/›|¶|"/.test(addr) && body) { const r = L.call('resolve-address', [addr, listOf([new L.Pair(title, body)])]); if (r instanceof L.Pair) { const p = num(r.cdr), le = body.indexOf('\n', p), t = body.slice(p, le < 0 ? body.length : le).trim().replace(/^([-*+]|\d+\.)\s+|^#+\s+/, ''); text = t || title; } }
      if (text === null) text = title;
    }
  }
  if (MD.rcache.size > 2000) MD.rcache.clear();
  MD.rcache.set(key, { gen, text });
  return text;
}
const displayText = (addr: string) => { const t = resolveRef(addr); return t === null ? addr + ' · not found' : t; };
/* Use the displayed token's bounds and target, rather than following a second grammar in examples/in code. */
function linkAt(b: EdBuffer, p: number) {
  const r = b.rope, ls = bol(r, p), le = eol(r, p), query: MdLinkQuery = { pos: p };
  if (p < le) lexMdSeg(b, ls, le, r.slice(ls, le), ls, query);
  return query.hit || null;
}
/* The references whose display text replaces their source in the window: those not on the point's line. */
function refsIn(b: EdBuffer, from: number, to: number) {
  const lx = H.lexSeg!(b, from, to, b.rope.slice(from, to)) as MdLex | null;
  return lx && lx.refs ? lx.refs : [];
}

/* Read-only facts for edits; keep the cached lexer and grammar in one place. */
D('markdown-line-context', 'POSITION', 'Markdown context of the line at POSITION: front-matter, code, or text.', ([p]: SchemeValue[]) => {
  const b = cur(), ls = bol(b.rope, num(p) - 1);
  return intern(ls <= frontMatterEnd(b) ? 'front-matter' : inFence(b, ls) ? 'code' : 'text');
});
D('markdown-list-match', 'LINE', 'Match LINE with the configured notes-list grammar, returning the matched text and capture groups, or #f.', ([s]: SchemeValue[]) => {
  const match = rx('notes-list-item-regexp').exec(str(s));
  return match ? listOf(Array.from(match, value => value ?? false)) : false;
});
function tableCells(text: string) {
  const cells: string[] = [];
  let p = text.startsWith('|') ? 1 : 0, i = tablePipe(text, p);
  if (i < 0 && p === 0) return [];
  for (; i >= 0; i = tablePipe(text, p)) { cells.push(text.slice(p, i).trim()); p = i + 1; }
  if (p < text.length) cells.push(text.slice(p).trim());
  return cells;
}
/* Text of a pipe row, which no quote, heading or list item is. */
const pipeRowText = (line: string) => { const text = line.trim(); return /^(?:>|#{1,6}\s|(?:[-*+]|\d+[.)])\s)/.test(text) ? '' : text; };
/* What a line says behind its quote marks. */
const unquoted = (line: string) => line.replace(/^\s*(?:>\s*)*/, '').trimEnd();
const quoteDepth = (line: string) => /^\s*(?:>\s*)*/.exec(line)![0].replace(/\s/g, '').length;
/* The run of pipe rows asked about last: filling asks about every line of a table. */
const pipeRuns = new WeakMap<EdBuffer, { ver: number; start: number; end: number; table: boolean }>();
/* Is the line at LS in a table, or one in a quote: a run of pipe rows, as deep in quotes, with a delimiter row, or one that starts with a pipe? */
function inTable(b: EdBuffer, ls: number) {
  const r = b.rope, known = pipeRuns.get(b);
  if (known && known.ver === b.ver && known.start <= ls && ls < known.end) return known.table;
  const depth = quoteDepth(r.slice(ls, eol(r, ls)));
  const row = (s: number) => {
    const line = r.slice(s, eol(r, s)), text = pipeRowText(unquoted(line));
    return tablePipe(text) >= 0 && quoteDepth(line) === depth ? text : '';
  };
  let text = row(ls), start = ls, end = ls, table = false;
  if (!text) return false;
  const see = () => { table ||= text[0] === '|' || TABLE_DELIM_RE.test(text); };
  for (; text; text = end <= r.length ? row(end) : '') { see(); end = eol(r, end) + 1; }
  while (start > 0 && (text = row(bol(r, start - 1)))) { see(); start = bol(r, start - 1); }
  pipeRuns.set(b, { ver: b.ver, start, end, table });
  return table;
}
D('markdown-verbatim-line?', 'POSITION', 'Is the line at POSITION one whose line breaks have a meaning in Markdown: a heading with its underline, a rule, or a line of a table, a fenced code block with its delimiters, or the front matter?', ([p]: SchemeValue[]) => {
  const b = cur();
  if (!isMd(b)) return false;
  const ls = bol(b.rope, num(p) - 1), le = eol(b.rope, ls), line = b.rope.slice(ls, le), text = unquoted(line);
  const next = le < b.rope.length ? b.rope.slice(le + 1, eol(b.rope, le + 1)) : '';
  const under = quoteDepth(next) === quoteDepth(line) ? unquoted(next) : null;
  return ls <= frontMatterEnd(b) || !!fenceAt(fenceCache(b).ranges, ls) || /^#{1,6}\s/.test(text) || HR_RE.test(text) || rx('notes-md-setext-regexp').test(text) ||
    setextLevel(text, under, rx('notes-md-setext-regexp'), rx('notes-list-item-regexp'), fenceRegexp(b)) > 0 || inTable(b, ls);
});
D('markdown-table-rows', 'POSITION', 'Lex the accessible pipe-row run at POSITION. Return #(START END ROW INDENT ROWS) with a zero-based ROW index, each row #(delimiter? cells widths), or #f.', ([pos]: SchemeValue[]) => {
  const b = cur(), r = b.rope;
  let lo = b.restriction?.s ?? 0, hi = b.restriction?.e ?? r.length;
  const point = num(pos) - 1;
  if (point < lo || point > hi) return false;
  // A cut through a physical row is not a table boundary. Do not lex that row.
  if (lo > 0 && r.at(lo - 1) !== '\n') {
    const next = r.lineStart(r.lineOf(lo) + 1);
    if (next <= lo || point < next) return false;
    lo = next;
  }
  if (hi < r.length && r.at(hi) !== '\n') {
    hi = r.lineStart(r.lineOf(hi));
    if (point >= hi) return false;
  }
  const front = frontMatterEnd(b), fences = fenceCache(b).ranges;
  let cached: Map<string, number> | undefined;
  const width = (cell: string) => {
    let n = cached?.get(cell);
    if (n === undefined) {
      n = 0;
      for (const c of cell) n += Ed.display?.charWidth(c.codePointAt(0)!) ?? 1;
      (cached ??= new Map()).set(cell, n);
    }
    return n;
  };
  // Successive rows with the same spelling can share read-only lexer facts.
  let previousText = '', previous: [boolean, string[], number[]] | null = null;
  const row = (s: number, e: number) => {
    if (s <= front || fenceAt(fences, s)) return null;
    const text = pipeRowText(r.slice(s, e));
    if (text === previousText) return previous;
    const cells = tableCells(text);
    if (!cells.length) return null;
    previousText = text;
    return previous = [TABLE_DELIM_RE.test(text), cells, cells.map(width)];
  };
  let start = bol(r, point), end = eol(r, point);
  const at = row(start, end);
  if (!at) return false;
  const rows = [at];
  while (start > lo) {
    const prev = bol(r, start - 1), cells = row(prev, start - 1);
    if (!cells) break;
    rows.push(cells);
    start = prev;
  }
  rows.reverse();
  const index = rows.length - 1;
  for (let p = end + 1; p < hi; p = end + 1) {
    const next = eol(r, p), cells = row(p, next);
    if (!cells) break;
    rows.push(cells);
    end = next;
  }
  const indent = /^[ \t]*/.exec(r.slice(start, eol(r, start)))![0];
  return [start + 1, end + 1, index, indent, rows];
});
D('markdown-link-at', '[pos]', 'The link at POS (default point): #(kind target start end) with kind wiki, ref, inline or url and 1-based positions, or #f.', ([p]: SchemeValue[]) => {
  const b = cur(), lk = linkAt(b, L.absent(p) ? b.pt : num(p) - 1);
  return lk ? [intern(lk.kind), lk.target, lk.s + 1, lk.e + 1] : false;
});
function headingSlug(title: string) {
  return title.toLowerCase().replace(/[^\p{L}\p{N}\p{M}_\s-]/gu, '').replace(/\s+/g, '-');
}
function gotoHeading(b: EdBuffer, id: string) {
  const seen = new Set<string>();
  for (const item of imenuItems(b)) {
    const name = item.name.trim();
    let key = headingIdentifier(name);
    if (!key) {
      const base = headingSlug(name); key = base;
      for (let i = 1; seen.has(key); i++) key = base + '-' + i;
    }
    seen.add(key);
    if (id === key) { b.pt = item.pos; Ed.revealFold(b, item.pos); return; }
  }
  const pos = headingIdPosition(b, frontMatterEnd(b) + 1, id);
  if (pos >= 0) { b.pt = pos; Ed.revealFold(b, pos); return; }
  signal('user-error', 'No heading with anchor #' + id);
}
/* A link's target: blanks and parentheses would end it, and a % that starts no byte could not be decoded. */
D('%markdown-encode-link', 'TARGET [FILE]', 'TARGET as an inline link holds it, percent-encoded where it must be. With FILE, TARGET is a file name: no %20 or #heading in it is read as one.', ([target, file]: SchemeValue[]) =>
  str(target).replace(file === true ? /[\s()%#]/g : /[\s()]|%(?![\da-f]{2})/gi, c => c === '(' ? '%28' : c === ')' ? '%29' : encodeURIComponent(c)));
/* A link can hold a % that encodes nothing, beside others that do. */
const decodeLink = (s: string) => s.replace(/%[0-7][\da-f]|%[c-f][\da-f](?:%[89ab][\da-f]){1,3}/gi, c => { try { return decodeURIComponent(c); } catch { return c; } });
async function openLink(target: string) {
  const ref = /^(?:id|brain):(.+)$/i.exec(target)?.[1];
  if (ref) { await Brain.open(decodeLink(ref)); return; }
  if (/^(?:https?|mailto|ftp):/i.test(target)) { Ed.message(Ed.openUrl(target) || 'Opened ' + target); return; }
  const hash = target.indexOf('#'), b = cur();
  const anchor = hash < 0 ? null : decodeLink(target.slice(hash + 1));
  const dest = decodeLink(hash < 0 ? target : target.slice(0, hash));
  let visited: unknown = b;
  if (dest) {
    const file = b.file, remote = H.remoteFiles;
    let name = dest;
    if (!/^~?\//.test(dest) && !remote?.isPath(dest)) {
      if (!file && b.brainNote) signal('user-error', 'This note has no directory for relative file links');
      const dir = file ? remote?.isPath(file) ? remote.parent(file).replace(/\/$/, '') + '/' : file.slice(0, file.lastIndexOf('/') + 1) : '';
      name = dir + dest;
      if (!Ed.host.files && !remote?.isPath(file)) {
        const parts: string[] = [];
        for (const p of name.split('/')) if (p === '..' && parts.length) parts.pop(); else if (p && p !== '.') parts.push(p);
        name = parts.join('/');
      }
    }
    visited = await Ed.callWithEditorIO(intern('find-file'), [name]);
  }
  if (anchor && visited instanceof Ed.Buffer) gotoHeading(visited, anchor);
}
D('%markdown-open-note-title', 'title', 'Open the note with TITLE or alias from the local corpus, then second-brain.', async ([title]: SchemeValue[]) => {
  const [name, anchor] = str(title).split('#', 2);
  if (L.fnOrNull(intern('%local-notes-path'))) {
    const path = L.call('%local-notes-path', [name]);
    if (typeof path === 'string') {
      const b = await Ed.callWithEditorIO(intern('find-file'), [path]);
      if (anchor && b instanceof Ed.Buffer) gotoHeading(b, anchor);
      return false;
    }
  }
  const ref = await Brain.noteTitled(name);
  if (ref) await Brain.open(ref);
  else Ed.message('No page opener for [[' + title + ']] (set wiki-follow-function)');
  return false;
});
D('%markdown-open-link', 'target', 'Open an inline Markdown link or URL at its already parsed target.', async ([target]: SchemeValue[]) => {
  await openLink(str(target)); return false;
});
D('markdown-page-name', '[buffer]', 'The page name of BUFFER: its buffer-local page-name, else its file name without directory and extension.', ([bb]: SchemeValue[]) => pageName(Ed.toBuffer(bb === undefined ? false : bb)));
D('markdown-find-page', 'name', 'The open Markdown buffer whose page name is NAME (ignoring case), or #f.', ([n]: SchemeValue[]) => findPage(str(n)) || false);
D('markdown-block-ref-at-point', '', 'A ((reference)) to the block at point: the address of block-address, formatted.', () => {
  const b = cur(), a = L.call('block-address', [pageName(b), b.text, b.pt]);
  return '((' + L.call('format-address', [a]) + '))';
});
D('markdown-resolve-ref', 'address', 'The text an ((ADDRESS)) shows, or #f when nothing names it.', ([a]: SchemeValue[]) => resolveRef(str(a), true) ?? false);
D('markdown-resolve-ref-position', 'address', 'The open buffer and 1-based position an ((ADDRESS)) names, as (buffer . pos), or #f.', ([a]: SchemeValue[]) => { const h = resolveLocal(str(a).trim()); return h ? new L.Pair(h.b, h.pos + 1) : false; });
D('%markdown-follow-index-ref', 'address', 'Visit the local indexed note and line an ADDRESS names.', async ([a]: SchemeValue[]) => {
  const hit = L.fnOrNull(intern('%local-notes-reference')) && L.call('%local-notes-reference', [a, true]);
  if (!Array.isArray(hit) || typeof hit[0] !== 'string' || typeof hit[1] !== 'number')
    return signal('user-error', `((${str(a)})) is not found`);
  const b = await Ed.callWithEditorIO(intern('find-file'), [hit[0]]);
  if (b instanceof Ed.Buffer) { b.pt = lineStartB(b, hit[1]); Ed.revealFold(b, b.pt); }
  return false;
});

D('%install-local-note-commands', '', 'Make local notes queries available interactively.', () => {
  const interactive = L.S.gensym('notes-interactive');
  const field = (row: SchemeValue, key: string) => arr(row).find(p => p instanceof L.Pair && p.car === intern(key)) as SchemePair | undefined;
  const show = (name: string, rows: string[], none = 'No matches') => {
    const b = Ed.getBufferCreate(name);
    b.text = rows.length ? rows.join('\n') + '\n' : none + '\n';
    b.pt = 0; b.modified = false;
    Ed.popToBuffer(b, true);
  };
  const bind = (name: string, spec: () => SchemeValue[] | Promise<SchemeValue[]>, output: (value: SchemeValue) => void) => {
    const proc = L.toFn(intern(name));
    CMD(name, async () => [interactive, ...await spec()], proc.params as string, proc.doc as string, (args: SchemeValue[]) => {
      if (args[0] !== interactive) return L.callProc(proc, args);
      const value = L.callProc(proc, args.slice(1));
      output(value);
      return value;
    });
  };
  bind('notes-backlinks', async () => [cur().file || await Ed.readMini('Backlinks for note: ', '', () => arr(L.call('notes-find')).map(String))],
    value => show('*Note Backlinks*', arr(value).map(row => `${field(row, 'srcFile')?.cdr}:${field(row, 'line')?.cdr}: ${field(row, 'dst')?.cdr}`)));
  bind('notes-grep', async () => [await Ed.readMini('Notes grep regexp: ')],
    value => show('*Notes Grep*', arr(value).map(row => { const [path, line, , text] = row as SchemeValue[]; return `${path}:${line}: ${text}`; })));
  bind('notes-tasks', () => [], value => show('*Notes Tasks*',
    arr(value).map(row => `${field(row, 'path')?.cdr}:${field(row, 'line')?.cdr}: ${field(row, 'kw')?.cdr} ${field(row, 'title')?.cdr}`),
    'No tasks.  A task is a list item or heading that begins with a word such as TODO: "- [ ] TODO Buy milk".'));
  bind('notes-rebuild', () => [], () => Ed.message('Notes index rebuilt'));
  return false;
});
D('markdown-ref-overlays', '[from to]', 'The ((references)) between FROM and TO (1-based, default the whole buffer) that are shown as their resolved text: a list of #(start end text), the point\'s line excluded.', ([f, t]: SchemeValue[]) => {
  const b = cur(), from = L.absent(f) ? 0 : num(f) - 1, to = L.absent(t) ? b.rope.length : num(t) - 1;
  return listOf(refsIn(b, from, to).map(x => [x.s + 1, x.e + 1, displayText(x.addr)]));
});
D('markdown-face-at', '[pos]', 'The face (a symbol, markdown-*) of the character at POS (default point) in the current buffer, or #f for none.', ([p]: SchemeValue[]) => { const b = cur(), f = faceAt(b, L.absent(p) ? b.pt : num(p) - 1); return f ? intern(f) : false; });
D('markdown-faces', '', 'The faces markdown-mode uses, as symbols.', () => listOf(FACES.filter(Boolean).map(intern)));
D('markdown-stats', '', 'Counters of the lexer for tests, including work applying emphasis and recovering table context.', () => listOf(Object.entries(MD.stats).map(([k, v]) => new L.Pair(intern(k.replace(/[A-Z]/g, c => '-' + c.toLowerCase())), v))));
D('markdown-reset-stats', '', 'Zero the lexer counters.', () => { for (const k in MD.stats) MD.stats[k as keyof typeof MD.stats] = 0; return false; });

/* Positional lexer facts, not a fold plan: suitable for outline views and heading pickers.
   Unlike imenu labels this follows outline ATX syntax, including bare marker lines. */
D('markdown-outline-headings', '', 'Vector of #(START LEVEL LINE-END) for accessible outline headings in order. Positions are one-based; LINE-END is clipped to point-max.', () => {
  const b = cur(), r = b.rope, rows: number[][] = [];
  if (!isMd(b)) return rows;
  const lo = b.restriction?.s ?? 0, hi = b.restriction?.e ?? r.length;
  for (let p = lo; p < hi;) {
    if (r.charCodeAt(p) === 35 && (p === 0 || r.charCodeAt(p - 1) === 10)) {
      const level = headingLevel(b, p);
      if (level) rows.push([p + 1, level, Math.min(hi, eol(r, p)) + 1]);
    }
    if (hi < r.length) p = eol(r, p) + 1; // Don't search the inaccessible suffix for another heading.
    else {
      const nl = r.indexOf('\n#', p);
      if (nl < 0) break;
      p = nl + 1;
    }
  }
  return rows;
});

/* The heading lexer supplies titles and levels, before a consumer indents them for display. */
function* imenuHeadings(b: EdBuffer) {
  const t = b.text, fm = frontMatterEnd(b);
  for (const m of t.matchAll(rx('notes-md-heading-regexp', 'gm'))) {
    if (m.index <= fm || inFence(b, m.index)) continue;
    const close = CLOSE_HEADING.exec(m[0]), title = close ? m[0].slice(m[1].length, close.index).trim() : m[2];
    yield { title, level: m[1].length, pos: m.index };
  }
}
function imenuItems(b: EdBuffer): MdImenuItem[] {
  return Array.from(imenuHeadings(b), ({ title, level, pos }) => ({ name: '  '.repeat(level - 1) + title, kind: 'heading', pos }));
}
D('markdown-imenu-items', '[buffer]', 'The imenu items of BUFFER: its headings as (name kind . position), position 1-based.', ([bb]: SchemeValue[]) => listOf(imenuItems(Ed.toBuffer(bb === undefined ? false : bb)).map(it => new L.Pair(it.name, new L.Pair(intern(it.kind), it.pos + 1)))));
D('%markdown-heading-facts', '', 'Vector of #(TITLE LEVEL POSITION) for imenu headings in the current buffer, with one-based positions.', () =>
  Array.from(imenuHeadings(cur()), ({ title, level, pos }) => [title, level, pos + 1]));

/* ---------- wiki-capf: the corfu popup after [[ ---------- */
function wikiPrefix(b: EdBuffer) {
  const r = b.rope, ls = bol(r, b.pt), before = r.slice(ls, b.pt), m = /\[\[([^\[\]\n]*)$/.exec(before);
  return m ? { start: b.pt - m[1].length, text: m[1] } : null;
}
function wikiCandidates(b: EdBuffer, prefix: string, fresh: boolean) {
  const names: { n: string; ann: string }[] = [], seen = new Set<string>();
  const add = (n: SchemeValue, ann: string) => { if (typeof n === 'string' && n && !seen.has(n)) { seen.add(n); names.push({ n, ann }); } };
  for (const x of arr(L.get('wiki-candidates') ?? NIL)) add(x, '');
  if (L.fnOrNull(intern('%local-notes-candidates'))) for (const x of arr(L.call('%local-notes-candidates', [fresh]))) add(x, 'note');
  for (const pb of mdBuffers()) add(pageName(pb), 'page');
  if (H.linkNames) for (const x of H.linkNames()) add(x.name, x.ann);
  const lower = prefix.toLowerCase(), closes = b.rope.slice(b.pt, b.pt + 2) === ']]';
  const score = (n: string) => { const l = n.toLowerCase(); return l.startsWith(lower) ? 0 : l.includes(lower) ? 1 : -1; };
  return names.map(x => ({ x, sc: score(x.n) })).filter(y => y.sc >= 0).sort((a, c) => a.sc - c.sc || (a.x.n < c.x.n ? -1 : 1)).slice(0, 200)
    .map(y => ({ text: y.x.n + (closes ? '' : ']]'), score: y.sc, ann: y.x.ann }));
}
function openWiki(b: EdBuffer, auto: boolean) {
  const p = wikiPrefix(b); if (!p) return false;
  const cands = wikiCandidates(b, p.text, !auto);
  if (!cands.length) { if (E.corfu && E.corfu.wiki) E.corfu = null; return false; }
  E.corfu = { start: p.start, prefix: p.text, cands, index: 0, scroll: 0, auto, wiki: true };
  return true;
}
D('%wiki-capf', '', 'Open the completion popup for the [[link before point: #t when it has candidates.', () => openWiki(cur(), false));
{
  const prevPost = H.postCommand;
  H.postCommand = (def, b, failed) => {
    if (prevPost) prevPost(def, b, failed);
    if (E.depth > 0 || E.mini) return;
    if (L.cmdSym(def) !== intern('self-insert-command')) return;
    const cb = E.current;
    if (!isMd(cb) || !truthy(L.get('corfu-auto'))) return;
    const st = EC.stateOf(cb);
    if (st === 'insert' || st === null || st === 'emacs') openWiki(cb, true);
  };
}

/* ---------- auto-mode-alist, links by mouse, the display pass ---------- */
L.defvar('auto-mode-alist', listOf([L.cons('\\.(md|markdown|mdown)$', intern('markdown-mode'))]), 'File name regexp and major mode pairs, tried in order.');
L.defvar('notes-directory', '', 'Notes directory of the current editor owner. Empty means paths are relative to the store.');
L.defvar('wiki-follow-function', false, 'Procedure called with a wiki link target, or #f to switch to an open page.');
L.defvar('wiki-candidates', NIL, 'Additional wiki link completion candidates.');
L.defvar('resolve-ref-function', false, 'Procedure that resolves a block address to text, or #f.');
L.evalText(`
(defvar-local page-name #f "The page name of this buffer (a string), or #f for the file name without its extension.")
(defvar-local markdown-comment-regexp #f
  "The lines that are comments to be shown short: a regexp, or a procedure that gives one, or #f for none.
Of such a line only what the groups matched is shown, dimmed; with point on the line all of it is.")
(defvar markdown-todo-cycle-order '("TODO" "NEXT" "WAITING" "DONE")
  "Task states that markdown-todo-cycle steps through.")
(defvar markdown-todo-columns
  '(("TODO" . "TODO") ("SOMEDAY" . "TODO") ("LATER" . "TODO")
    ("NEXT" . "NEXT") ("DOING" . "NEXT") ("NOW" . "NEXT")
    ("WAITING" . "WAITING") ("HOLD" . "WAITING")
    ("DONE" . "DONE") ("CANCELLED" . "DONE"))
  "Task keyword to state mapping used by markdown-todo-cycle.")
`);
{
  const prevModeFor = H.modeFor, cache = new Map<string, RegExp>();
  H.modeFor = name => {
    const al = L.get('auto-mode-alist');
    if (al) for (const p of arr(al)) {
      if (!(p instanceof L.Pair) || typeof p.car !== 'string') continue;
      let re = cache.get(p.car); if (!re) { try { re = new RegExp(p.car); } catch (e) { re = /$^/; } cache.set(p.car, re); }
      if (re.test(name)) return p.cdr instanceof Sym ? p.cdr.name : String(p.cdr);
    }
    return prevModeFor ? prevModeFor(name) : null;
  };
}
{
  /* A click on a [[link]] or a ((reference)) follows it, after the click placed point; Shift-click only places point. */
  const prevMouse = H.mouseDown;
  H.mouseDown = (b, p) => {
    if (prevMouse) prevMouse(b, p); else { b.pt = p; b.markActive = false; }
    if (!isMd(b) || MD.shift) return;
    const lk = linkAt(b, p);
    if (lk && (lk.kind === 'wiki' || lk.kind === 'ref')) Ed.feedKey('<cmd:' + (lk.kind === 'wiki' ? 'wiki-follow' : 'markdown-follow-ref') + '>');
  };
  if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('mousedown', e => { MD.shift = !!e.shiftKey; }, true);
}
{
  /* After the lines are drawn, the span of each ((reference)) off the point's line shows its resolved text. */
  const prevOverlay = H.renderOverlay;
  H.renderOverlay = () => {
    if (prevOverlay) prevOverlay();
    if (!E.frame || !Ed.windowList) return;
    for (const w of Ed.windowList()) {
      const b = w.buffer, lx = b && b._mlx as MdLex | undefined;
      if (!isMd(b) || !w.view || !lx || !lx.refs.length) continue;
      for (const span of w.view.querySelectorAll<HTMLElement>('span.markdown-block-ref-display')) {
        const ln = span.closest<HTMLElement>('.ln'); if (!ln) continue;
        const pos = Number(ln.dataset.o) + Number(span.dataset.o);
        const ref = lx.refs.find(x => pos >= x.s && pos < x.e); if (!ref) continue;
        const text = pos === ref.s ? displayText(ref.addr) : '';
        if (span.textContent !== text) span.textContent = text;
        if (pos === ref.s) { const title = '((' + ref.addr + ')) · RET or click to jump'; if (span.title !== title) span.title = title; }
      }
    }
  };
}

/* ---------- the look: faces as classes; --md-* first (the frame runtime sets them from the board's --syn-* tokens), then Edwin's own variables ---------- */
const CSS = `
.text .markdown-heading-1 { color: var(--md-heading, var(--kw)); font-weight: 700; }
.text .markdown-heading-2 { color: var(--md-heading, var(--fn)); font-weight: 700; }
.text .markdown-heading-3 { color: var(--md-heading, var(--st)); font-weight: 600; }
.text .markdown-heading-4, .text .markdown-heading-5, .text .markdown-heading-6 { color: var(--md-heading, var(--dc)); font-weight: 600; }
.text .markdown-markup { color: var(--md-markup, var(--dim)); }
.text .markdown-bold { font-weight: 700; }
.text .markdown-italic { font-style: italic; }
.text .markdown-bold-italic { font-weight: 700; font-style: italic; }
.text .markdown-strike { text-decoration: line-through; color: var(--md-markup, var(--dim)); }
.text .markdown-code, :where(.text) .markdown-code-block { color: var(--md-code, var(--st)); background: var(--md-code-bg, rgb(127 127 127 / 0.12)); border-radius: 3px; }
.text .markdown-fence { color: var(--md-markup, var(--dim)); background: var(--md-code-bg, rgb(127 127 127 / 0.12)); }
.text .markdown-link, .text .markdown-wiki-link { color: var(--md-link, var(--st)); text-decoration: underline; cursor: pointer; }
.text .markdown-url { color: var(--md-link, var(--st)); }
.text .markdown-image { color: var(--md-image, var(--dc)); }
.text .markdown-block-ref { color: var(--md-ref, var(--co)); }
.text .markdown-block-ref-display { color: var(--md-ref, var(--co)); background: var(--md-ref-bg, rgb(127 127 127 / 0.1)); border-radius: 3px; cursor: pointer; }
.text .markdown-anchor { color: var(--md-anchor, var(--dim)); background: var(--md-tag-bg, rgb(127 127 127 / 0.12)); border-radius: 3px; font-size: 0.85em; }
.text .markdown-tag { color: var(--md-tag, var(--co)); background: var(--md-tag-bg, rgb(127 127 127 / 0.12)); border-radius: 3px; }
.text .markdown-list { color: var(--md-list, var(--kw)); font-weight: 700; }
.text .markdown-checkbox { color: var(--md-checkbox, var(--co)); font-weight: 600; }
.text .markdown-checkbox-done { color: var(--md-markup, var(--dim)); }
.text .markdown-task-todo, .text .markdown-task-someday, .text .markdown-task-later, .text .markdown-task-other { color: var(--md-task-todo, var(--rb1)); font-weight: 700; box-shadow: inset 0 0 0 1px currentColor; border-radius: 3px; }
.text .markdown-task-next, .text .markdown-task-doing, .text .markdown-task-now { color: var(--md-task-next, var(--rb2)); font-weight: 700; box-shadow: inset 0 0 0 1px currentColor; border-radius: 3px; }
.text .markdown-task-waiting, .text .markdown-task-hold { color: var(--md-task-waiting, var(--rb3)); font-weight: 700; box-shadow: inset 0 0 0 1px currentColor; border-radius: 3px; }
.text .markdown-task-done, .text .markdown-task-cancelled, .text .markdown-task-other-done { color: var(--md-task-done, var(--dim)); font-weight: 600; box-shadow: inset 0 0 0 1px currentColor; border-radius: 3px; }
.text .markdown-task-done-text { color: var(--md-task-done, var(--dim)); text-decoration: line-through; }
.text .markdown-field-key { color: var(--md-field, var(--fn)); }
.text .markdown-quote { font-style: italic; color: var(--md-quote, var(--dim)); }
.text .markdown-table { color: var(--md-table, var(--co)); }
.text .markdown-table-delimiter { color: var(--md-markup, var(--dim)); }
.text .markdown-hr { color: var(--md-markup, var(--rule)); }
.text .markdown-front-matter { color: var(--md-meta, var(--dim)); }
.text .markdown-hidden { display: none; }
.text .fold-ellipsis { color: var(--dim); }
`;
Ed.host.page.addStyle('markdown-css', CSS);

globalThis.Markdown = { MD, reveal: Ed.revealFold, openLink, headingLevel, headingOnLine, headingIdPosition, headingIdentifier, fenceBounds, isMarkdown: isMd, FACES, lexSeg: H.lexSeg, faceAt, linkAt, resolveRef, resolveLocal, pageName, findPage, imenuItems, inFence, fenceIndex, refsIn, displayText, taskKeywords, imagesInLine,
  /* The face names of the characters FROM..TO of B, for tests. */
  facesOf(b: EdBuffer, from: number, to: number) { const seg = b.rope.slice(from, to); const r = H.lexSeg!(b, from, to, seg) as MdLex | null; return r ? Array.from(r.cls, c => FACES[c]) : null; } };
interface MdKeywords { src: SchemeValue; dsrc: SchemeValue; all: string[]; done: string[] }
interface MdEmphasis { start: number; end: number; bucket: number; prev: number }
interface MdImage { s: number; e: number; path: string }
interface MdFenceBuffer { rope: Rope; ver?: number; restriction?: EdBuffer['restriction']; log?: EdLogEntry[]; locals?: EdBuffer['locals']; _mdf?: unknown; _mdfm?: unknown }
interface MdCandidates { markdown: BabelFenceCandidate[]; babel: BabelFenceCandidate[] }
interface MdFences {
  rope: EdText; len: number; ver?: number; re: RegExp; mdFrom: number; babelFrom: number;
  markdown: MdIndex<BabelFenceCandidate>; babel: MdIndex<BabelFenceCandidate>;
  bareCr?: MdIndex<number>;
  lastBody?: { ver: number; open: number; start?: number; end?: number };
  ranges: MdIndex<BabelFenceRange>; babelRanges: MdIndex<BabelFenceRange> | null;
}
interface MdFrontMatter { rope: EdText; ver?: number; end: number }
/* A link reports the same bounds and target used by the lexer. */
interface MdLink { kind: 'wiki' | 'ref' | 'inline' | 'url'; target: string; s: number; e: number }
interface MdLinkQuery { pos: number; hit?: MdLink }
/* A ((reference)) shown as its resolved text: S..E in the buffer. */
interface MdRef { s: number; e: number; addr: string }
/* what hooks.lexSeg gives back, cached as b._mlx */
interface MdLex { ver: number; from: number; to: number; fv: number; ptl: number; kw: SchemeValue; comment: RegExp | null; cls: Uint8Array; names: string[]; refs: MdRef[] }
interface MdHit { b: EdBuffer; pos: number }
interface MdImenuItem { name: string; kind: string; pos: number }
})();
