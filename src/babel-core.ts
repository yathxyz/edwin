/// <reference path="./babel-core.d.ts" />
/* Babel's shared Markdown reader, result writer and tangle planner. No file IO or code
   execution: edwind and standalone desktop Edwin supply those to the same Scheme engine. */
globalThis.EdBabelCore = (function () {
'use strict';
type Block = BabelSourceBlock;
type Result = BabelResult;
type Parsed = BabelParsed;
type AttrValue = BabelAttr;

/* Fences whose text is data bound to the block's id (HYPERNOTES "The format"); nothing runs them. */
const DATA_LANGS = new Set(['json', 'csv', 'tsv', 'sexp']);
/* tangle=yes names the file after the note, with this extension per language. */
const TANGLE_EXT: Record<string, string> = { scheme: 'scm', sh: 'sh', bash: 'sh', zsh: 'sh', python: 'py', javascript: 'js', js: 'js', json: 'json', csv: 'csv', tsv: 'tsv', sexp: 'sexp' };
/* noweb values that expand references when a block runs, and when it is tangled. */
const NOWEB_EVAL = new Set(['yes', 'eval', 'no-export', 'strip-export', 'strip-tangle']);
const NOWEB_TANGLE = new Set(['yes', 'tangle', 'no-export', 'strip-export']);
const NOWEB_DEPTH = 64, NOWEB_MAX = 4 * 1024 * 1024;

class BabelError extends Error {}

/* ---------- lines ---------- */
interface Line { text: string; start: number; next: number }
function linesOf(text: string): Line[] {
  const out: Line[] = [];
  let pos = 0;
  const newline = /\r\n?|\n/g;
  for (let m; (m = newline.exec(text));) {
    out.push({ text: text.slice(pos, m.index), start: pos, next: newline.lastIndex });
    pos = newline.lastIndex;
  }
  out.push({ text: text.slice(pos), start: pos, next: text.length });
  return out;
}
const onlyBlank = (text: string, a: number, b: number) => a <= b && /^[ \t\r\n]*$/.test(text.slice(a, b));

/* ---------- info string attributes ---------- */
/* Double- or single-quoted runs stay one token (quotes kept). */
function tokens(s: string): string[] {
  const out: string[] = [];
  const re = /(?:[^\s"']+|"(?:[^"\\]|\\.)*"|'[^']*')+/g;
  for (let m; (m = re.exec(s));) out.push(m[0]);
  return out;
}
const unquote = (s: string) => (/^"(?:[^"\\]|\\.)*"$/.test(s) ? s.slice(1, -1).replace(/\\(.)/g, '$1') : /^'[^']*'$/.test(s) ? s.slice(1, -1) : s);
/* in= items: `name=ref` or a bare `ref` that binds its own name. */
function varItems(s: string): [string, string][] {
  const out: [string, string][] = [];
  for (const it of s.split(',').map(x => x.trim()).filter(Boolean)) {
    const i = it.indexOf('=');
    if (i > 0) out.push([it.slice(0, i).trim(), it.slice(i + 1).trim()]);
    else out.push([it, it]);
  }
  return out;
}
/* Attributes after the language, with optional braces: name=id or #id, .class, key=value, flag. */
function markdownAttrs(s: string | undefined): { id: string | null; classes: string[]; attrs: Record<string, AttrValue>; vars: [string, string][] } {
  const attrs: Record<string, AttrValue> = {}, classes: string[] = [];
  let id: string | null = null, vars: [string, string][] = [];
  for (const t of tokens(s || '')) {
    if (t[0] === '#' && t.length > 1) id = t.slice(1);
    else if (t[0] === '.' && t.length > 1) classes.push(t.slice(1));
    else {
      const i = t.indexOf('=');
      if (i > 0) {
        const k = t.slice(0, i), v = unquote(t.slice(i + 1));
        if (k === 'name') id = v || null;
        else if (k === 'in') vars.push(...varItems(v));
        else attrs[k] = v;
      } else attrs[t] = true;
    }
  }
  return { id, classes, attrs, vars };
}

/* ---------- reading ---------- */
const FENCE_RUN = /`{3,}|~{3,}/;
const FENCE_ROW = /^([ \t]*(?:(?:>|(?:[-*+]|\d{1,9}[.)])(?= ))[ \t]*)*)(?:`{3,}|~{3,})/;
const FENCE_PREFIX = /^ {0,3}(?:`{3,}|~{3,})/;
const MD_FENCE_PREFIX = /^[ \t]*(`{3,}|~{3,})/;
const CONTAINER_START = / {0,3}(?:(>) ?|(?:[-*+]|\d{1,9}[.)])(?: {1,4}(?! )| (?= {4})|(?=\r?$)))/y;
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t\r]*$/;
const BLANK = /^[ \t\r]*$/;

function fenceCandidate(line: string, pos: number, next: number): BabelFenceCandidate | null {
  const m = FENCE_ROW.exec(line);
  return m ? { pos, next, line, continuation: /(?:^ {2}|> {3})/.test(m[1]) } : null;
}
function spaces(line: string, at: number, width: number) {
  const end = at + width;
  while (at < end && line[at] === ' ') at++;
  return at;
}
function afterQuote(line: string, marker: number) { return marker + (line[marker + 1] === ' ' ? 2 : 1); }
function fenceLinePrefix(line: string, prefix: string, minIndent = 0, quotePadding?: readonly number[]): number | null {
  let at = 0, p = 0, quote = 0;
  for (let mark; (mark = prefix.indexOf('>', p)) >= 0; p = mark + 2, quote++) {
    const required = mark - p - (quotePadding?.[quote] ?? 0), marker = spaces(line, at, required + 3);
    if (marker - at < required || line[marker] !== '>') return null;
    at = afterQuote(line, marker);
  }
  const end = spaces(line, at, prefix.length - p);
  return end - at >= minIndent || BLANK.test(line.slice(end)) ? end : null;
}
/* A quote must be explicit on every line of a fence. List continuations may be blank, but otherwise
   must still have their full item indent. Residual opener indentation is not a container. */
function continuation(line: string, containers: BabelFenceContainer[]) {
  let at = 0, depth = 0;
  for (const c of containers) {
    if (c === '>') {
      const mark = spaces(line, at, 3);
      if (line[mark] !== '>') break;
      at = afterQuote(line, mark);
    } else {
      const next = spaces(line, at, c);
      if (next - at < c && !BLANK.test(line.slice(next))) break;
      at = next;
    }
    depth++;
  }
  return { at, depth };
}
function containerOpen(line: string, inherited: BabelFenceContainer[]) {
  const { at, depth } = continuation(line, inherited);
  let end = at, containers = depth === inherited.length ? inherited : inherited.slice(0, depth);
  for (;;) {
    CONTAINER_START.lastIndex = end;
    const m = CONTAINER_START.exec(line);
    if (!m || (!m[1] && THEMATIC_BREAK.test(line.slice(end)))) break;
    if (containers === inherited) containers = inherited.slice();
    containers.push(m[1] ? '>' : m[0].length + (m[0].endsWith(' ') ? 0 : 1));
    end = CONTAINER_START.lastIndex;
  }
  return { at: end, containers };
}
/* Find the list context only for a potential continuation opener. A plain row resets it, and
   already parsed fences are passed as one unit so literal code cannot become a parent list. */
function inheritedContainers(rows: BabelFenceRows, pos: number, floor: number, seed: BabelFenceContainer[]) {
  const pending: string[] = [];
  for (; pos > floor;) {
    pos = rows.previous(pos);
    if (pos < floor) break;
    const { text } = rows.read(pos);
    if (!/^(?:[ \t\r]|>|$|(?:[-*+]|\d{1,9}[.)])(?= |\r?$))/.test(text)) { seed = []; break; }
    pending.push(text);
  }
  let stack = seed;
  for (let i = pending.length - 1; i >= 0; i--) stack = containerOpen(pending[i], stack).containers;
  return stack;
}
function delimiter(f: BabelFenceCandidate, containers: BabelFenceContainer[], at: number, markdown?: RegExp): BabelFenceDelimiter | null {
  const { line } = f, custom = markdown && markdown.source !== MD_FENCE_PREFIX.source;
  const rest = at ? line.slice(at) : line;
  // A custom regexp still matches the physical row, including any terminal CR. Do not shift its anchors.
  const m = custom ? MD_FENCE_PREFIX.test(rest) && markdown.exec(line) : (markdown ?? FENCE_PREFIX).exec(rest);
  const run = m && FENCE_RUN.exec(m[0]);
  if (!m || !run) return null;
  const indent = (custom ? 0 : at) + m.index + run.index, ch = run[0][0];
  if (indent < at) return null;
  let end = indent + run[0].length;
  while (line[end] === ch) end++;
  const tail = line.slice(end);
  // Keep the opener's optional pre-quote padding as well as mandatory list width. Spell
  // each quote's optional separator so an inserted logical space cannot become structural.
  let prefix = '', physical = 0, quotePadding: number[] | undefined;
  for (const c of containers) {
    if (c === '>') {
      const marker = spaces(line, physical, 3);
      (quotePadding ??= []).push(marker - physical);
      prefix += line.slice(physical, marker) + '> ';
      physical = afterQuote(line, marker);
    } else {
      prefix += ' '.repeat(c);
      physical += c;
    }
  }
  prefix += ' '.repeat(spaces(line, at, indent - at) - at);
  return { pos: f.pos, next: f.next, line, continuation: f.continuation, containers, prefix, quotePadding,
    indent, ch, len: end - indent, open: ch === '~' || !tail.includes('`'),
    close: markdown ? !/\S/.test(tail) : /^[ \t]*$/.test(tail) };
}
function fenceDelimiters(candidates: Iterable<BabelFenceCandidate>, from: number, rows: BabelFenceRows, markdown?: RegExp,
    initial?: BabelFenceDelimiter, resume?: BabelFenceResume) {
  const list: BabelFenceRange[] = [];
  let open = initial ?? null, check = Math.max(initial?.next ?? from, from), floor = resume?.floor ?? from;
  let seed = resume?.seed ?? [];
  const finish = (closer: BabelFenceDelimiter | null, limit: number) => {
    list.push({ opener: open!, closer, limit });
    floor = closer?.next ?? limit;
    seed = open!.containers;
    open = null;
    return resume?.afterRange?.(floor, seed);
  };
  const validate = (limit: number) => {
    if (!open?.containers.length) return;
    while (check < limit) {
      const validated = resume?.validatedThrough?.(open, check);
      if (validated !== undefined && validated > check) {
        check = Math.min(limit, validated);
        if (check === limit) break;
      }
      const { text, next } = rows.read(check);
      if (continuation(text, open.containers).depth !== open.containers.length) return finish(null, check);
      check = next;
    }
  };
  for (const f of candidates) {
    if (f.pos < check || f.pos < from) continue;
    if (validate(f.pos)) return list;
    if (open) {
      if (open.containers.length && (resume?.validatedThrough?.(open, f.pos) ?? f.pos) >= f.next) {
        check = f.next;
        continue;
      }
      const c = continuation(f.line, open.containers);
      if (c.depth === open.containers.length) {
        const close = delimiter(f, open.containers, c.at, markdown);
        if (close?.close && close.ch === open.ch && close.len >= open.len && finish(close, f.pos)) return list;
        if (open?.containers.length) check = f.next;
        continue;
      }
      if (finish(null, f.pos)) return list;
    }
    const parent = f.continuation ? inheritedContainers(rows, f.pos, floor, seed) : [];
    const c = containerOpen(f.line, parent), possible = delimiter(f, c.containers, c.at, markdown);
    if (possible?.open) {
      if (resume?.beforeOpener?.(possible)) return list;
      open = possible;
      if (open.containers.length) check = f.next;
    }
  }
  if (!validate(rows.end) && open) finish(null, rows.end);
  return list;
}
function fenceInfo(line: string, { indent, len }: BabelFenceDelimiter) {
  const tail = line.slice(indent + len), m = /^[ \t]*([^\s{`~]*)/.exec(tail)!;
  const info = tail.slice(m[0].length).trim();
  const a = markdownAttrs(info.startsWith('{') && info.endsWith('}') ? info.slice(1, -1) : info);
  return { ...a, lang: (m[1] || a.classes[0] || '').toLowerCase() };
}
function fenceContentEnd(text: BabelFenceText, start: number, close: number) {
  let end = close;
  if (end > start && text.charCodeAt(end - 1) === 10) end--;
  if (end > start && text.charCodeAt(end - 1) === 13) end--;
  return end;
}
function fenceBodySpan(text: BabelFenceText, open: number, close: number, start: number, lang: string, opener: BabelFenceDelimiter, closer: BabelFenceDelimiter): EdFenceBody {
  const end = fenceContentEnd(text, start, close), openToken = open + opener.indent, closeToken = close + closer.indent;
  let minIndent = 0;
  for (const c of opener.containers) minIndent = c === '>' ? 0 : minIndent + c;
  return { open, close, start, end, lang, prefix: opener.prefix, minIndent, quotePadding: opener.quotePadding,
    terminator: text.slice(end, close),
    openToken, openTokenEnd: openToken + opener.len, closeToken, closeTokenEnd: closeToken + closer.len };
}
function hasFrontMatterOpener(text: BabelFenceText) {
  if (text.slice(0, 3) !== '---') return false;
  for (let p = 3; p < text.length; p++) {
    const ch = text.charCodeAt(p);
    if (ch !== 32 && ch !== 9) return ch === 13 || ch === 10;
  }
  return true;
}
// A Markdown physical row may contain several Babel lines separated by bare CR.
const hasFrontMatterCloser = (row: string) => /(?:^|\r)(?:---|\.\.\.)[ \t]*(?:\r|$)/.test(row);
/* Babel's YAML envelope, allowing either --- or ... and only when closed. */
function frontMatterFrom(text: BabelFenceText) {
  if (!hasFrontMatterOpener(text)) return 0;
  let cr = text.indexOf('\r'), lf = text.indexOf('\n');
  for (let pos = 0;;) {
    const end = Math.min(cr < 0 ? text.length : cr, lf < 0 ? text.length : lf);
    const next = end === text.length ? end : end + (cr === end && lf === end + 1 ? 2 : 1);
    if (pos !== 0 && hasFrontMatterCloser(text.slice(pos, end))) return next;
    if (end === text.length) return 0;
    if (cr >= 0 && cr < next) cr = text.indexOf('\r', next);
    if (lf >= 0 && lf < next) lf = text.indexOf('\n', next);
    pos = next;
  }
}
function* lineCandidates(lines: Line[], from: number) {
  for (let i = from; i < lines.length; i++) {
    const f = fenceCandidate(lines[i].text, i, i + 1);
    if (f) yield f;
  }
}
// Maps are needed only by the preview. Record the reader's actual prefix decisions;
// never reconstruct a source position by searching the note for rendered body text.
type BodyMaps = Map<number, BabelTangleRun[]>;
function addRun(runs: BabelTangleRun[], from: number, to: number, origin: number, block: number, kind: BabelTangleRun['kind']) {
  if (from === to) return;
  const prev = runs.at(-1);
  if (prev && prev.to === from && prev.block === block && prev.kind === kind &&
      origin === prev.origin + (kind === 'literal' ? prev.to - prev.from : 0)) prev.to = to;
  else runs.push({ from, to, origin, block, kind });
}
function parse(text: string, bodyMaps?: BodyMaps): Parsed {
  const ls = linesOf(text);
  const blocks: Block[] = [], results: Result[] = [];
  let environment: string | null = null, first = 0;
  const from = frontMatterFrom(text);
  if (from) {
    for (first = 1; first < ls.length && ls[first].start < from; first++) {
      const m = /^env:[ \t]*(.*?)[ \t]*$/.exec(ls[first].text);
      if (m && m[1]) environment = unquote(m[1]);
    }
  }
  const fences = fenceDelimiters(lineCandidates(ls, first), first, {
    end: ls.length, read: pos => ({ text: ls[pos].text, next: pos + 1 }), previous: pos => pos - 1,
  });
  for (const { opener, closer, limit: j } of fences) {
    const i = opener.pos;
    const a = fenceInfo(ls[i].text, opener), { lang } = a;
    if (!lang) continue;
    const closed = closer !== null, end = closed ? ls[j].next : ls[j]?.start ?? text.length;
    const runs: BabelTangleRun[] | undefined = bodyMaps && lang !== 'result' && a.attrs.tangle !== undefined ? [] : undefined;
    if (runs) bodyMaps!.set(ls[i].start, runs);
    const bodyRows: string[] = [];
    let offset = 0;
    for (let k = i + 1; k < j; k++) {
      const row = ls[k], prefix = fenceLinePrefix(row.text, opener.prefix, 0, opener.quotePadding) ?? 0;
      const content = row.text.slice(prefix);
      bodyRows.push(content);
      if (runs) {
        addRun(runs, offset, offset + content.length, row.start + prefix, ls[i].start, 'literal');
        offset += content.length;
        if (k + 1 < j) {
          const eol = row.start + row.text.length;
          // Joining lines across a hidden quote/list/indent is not a literal edit, even for an LF.
          addRun(runs, offset, offset + 1, eol, ls[i].start,
            closed && !opener.prefix && text.charCodeAt(eol) === 10 ? 'literal' : 'generated');
          offset++;
        }
      }
    }
    const body = bodyRows.join('\n');
    const begin = ls[i].start, bodyStart = ls[i].next, bodyEnd = closed ? ls[j].start : end;
    if (lang === 'result') {
      const error = a.attrs.error !== undefined;
      const result: Result = { begin, end, text: body, error, of: typeof a.attrs.of === 'string' ? a.attrs.of : null };
      if (!error && a.attrs.image === true) {
        result.image = true;
        if (closed && j === i + 2) result.bodyStart = bodyStart;
      }
      results.push(result);
    } else {
      const attrs = environment === null ? a.attrs : { env: environment, ...a.attrs };
      blocks.push({ kind: DATA_LANGS.has(lang) ? 'data' : 'src', lang, id: a.id, attrs, vars: a.vars,
        begin, end, line: i + 1, bodyStart, bodyEnd, closed, body, result: null,
        fence: closer ? fenceBodySpan(text, begin, bodyEnd, bodyStart, lang, opener, closer) : null });
    }
  }
  attach(text, blocks, results);
  return { blocks, results, environment };
}

/* A result names its block (of=id); a nameless one belongs to the block right above it, with
   only blank lines between. The first result found for a block is its result. */
function attach(text: string, blocks: Block[], results: Result[]) {
  for (const r of results) {
    let b: Block | undefined;
    if (r.of) b = blocks.find(x => x.id === r.of && x.kind === 'src');
    else { for (let k = blocks.length - 1; k >= 0; k--) if (blocks[k].end <= r.begin) { if (blocks[k].kind === 'src' && onlyBlank(text, blocks[k].end, r.begin)) b = blocks[k]; break; } }
    if (b && !b.result) b.result = r;
  }
}

/* ---------- noweb (<<name>>) ---------- */
// Emit pieces of the logical body, carrying the offset that caused each piece. Only the
// outermost reference site is authoritative: a nested expansion is text, never an editor.
type Emit = (text: string, offset: number, kind: BabelTangleRun['kind']) => void;
interface Expansion { text: string; height: number }
const expanded = new WeakMap<Parsed, Map<Block, Expansion>>();
const references = new WeakMap<Parsed, Map<string, Block[]>>();
function named(parsed: Parsed, ref: string) {
  let names = references.get(parsed);
  if (!names) {
    references.set(parsed, names = new Map());
    const add = (name: string, b: Block) => {
      const parts = names!.get(name);
      if (parts) parts.push(b); else names!.set(name, [b]);
    };
    for (const b of parsed.blocks) {
      if (b.id) add(b.id, b);
      const alias = b.attrs['noweb-ref'];
      if (typeof alias === 'string' && alias !== b.id) add(alias, b);
    }
  }
  const parts = names.get(ref);
  if (!parts) throw new BabelError(`noweb: no block named ${ref}`);
  return parts;
}
function emitExpanded(parsed: Parsed, b: Block, depth: number, seen: Set<Block>, emit: Emit): number {
  if (depth > NOWEB_DEPTH) throw new BabelError('noweb references nest too deep');
  if (seen.has(b)) throw new BabelError(`noweb reference cycle through ${b.id || 'the block at line ' + b.line}`);
  seen.add(b);
  try {
    let length = 0, height = 0;
    const put: Emit = (s, at, kind) => {
      if (!s.length) return;
      length += s.length;
      if (length > NOWEB_MAX) throw new BabelError(`noweb: ${b.id || 'the block at line ' + b.line} expands past ${NOWEB_MAX} characters`);
      emit(s, at, kind);
    };
    const body = b.body, re = /<<([^<>\s()]+)>>/g;
    let start = 0, line = 0, lf = body.indexOf('\n');
    for (let m; (m = re.exec(body));) {
      while (lf >= 0 && lf < m.index) { line = lf + 1; lf = body.indexOf('\n', line); }
      put(body.slice(start, m.index), start, 'literal');
      const parts = named(parsed, m[1]);
      let prefix: string | undefined;
      for (let i = 0; i < parts.length; i++) {
        const part = expandedBlock(parsed, parts[i], depth + 1, seen);
        height = Math.max(height, 1 + part.height);
        if (i) {
          put('\n', m.index, 'generated');
          if (m.index > line) put(prefix ??= body.slice(line, m.index), line, 'generated');
        }
        let p = 0;
        if (m.index > line) for (let n; (n = part.text.indexOf('\n', p)) >= 0; p = n + 1) {
          put(part.text.slice(p, n + 1), m.index, 'expansion');
          put(prefix ??= body.slice(line, m.index), line, 'generated'); // As written, including earlier <<refs>>.
        }
        put(part.text.slice(p), m.index, 'expansion');
      }
      start = re.lastIndex;
    }
    put(body.slice(start), start, 'literal');
    return height;
  } finally { seen.delete(b); }
}
function expandedBlock(parsed: Parsed, b: Block, depth: number, seen: Set<Block>): Expansion {
  let memo = expanded.get(parsed);
  if (!memo) expanded.set(parsed, memo = new Map());
  const done = memo.get(b);
  if (done) {
    if (depth + done.height > NOWEB_DEPTH) throw new BabelError('noweb references nest too deep');
    return done;
  }
  let text = '';
  const height = emitExpanded(parsed, b, depth, seen, s => { text += s; });
  const result = { text, height };
  memo.set(b, result);
  return result;
}
const expand = (parsed: Parsed, b: Block) => expandedBlock(parsed, b, 0, new Set()).text;
const nowebOn = (b: Block, set: Set<string>) => { const v = b.attrs.noweb; return v === true || (typeof v === 'string' && set.has(v.toLowerCase())); };
const executionCode = (parsed: Parsed, b: Block) => b.kind === 'src' && nowebOn(b, NOWEB_EVAL) ? expand(parsed, b) : b.body;

/* ---------- data ---------- */
const NUMBER = /^[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/;
const cell = (s: string): string | number => (NUMBER.test(s.trim()) ? Number(s.trim()) : s);
/* One CSV/TSV record per line (quoted fields may hold the separator, "" and newlines). */
function delimited(text: string, sep: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], f = '', q = false, any = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; continue; }
    if (c === '"' && f === '') { q = true; any = true; }
    else if (c === sep) { row.push(f); f = ''; any = true; }
    else if (c === '\n') { if (any || f !== '') { row.push(f.replace(/\r$/, '')); rows.push(row); } row = []; f = ''; any = false; }
    else { f += c; any = true; }
  }
  if (any || f !== '') { row.push(f.replace(/\r$/, '')); rows.push(row); }
  return rows;
}
function jsonValue<V>(S: BabelScheme<V>, v: unknown): BabelValue<V> {
  if (Array.isArray(v)) return S.listOf(v.map(x => jsonValue(S, x)));
  if (v !== null && typeof v === 'object') return S.listOf(Object.entries(v).map(([k, x]) => S.cons(S.intern(k), jsonValue(S, x))));
  return v === null ? false : v as string | number | boolean;
}
function dataValue<V>(S: BabelScheme<V>, L: BabelLisp<V>, kind: string, text: string): BabelValue<V> {
  const rows = (rs: string[][]) => S.listOf(rs.map(r => S.listOf(r.map(c => cell(c)))));
  switch (kind) {
    case 'json': { let v; try { v = JSON.parse(text); } catch (e) { throw new S.SchemeError('error', `json: ${e.message}`, []); } return jsonValue(S, v); }
    case 'csv': return rows(delimited(text, ','));
    case 'tsv': return rows(delimited(text, '\t'));
    case 'sexp': { const xs = L.readAll(text); return xs.length === 1 ? xs[0] : S.listOf(xs); }
    /* A value result is the written value: read it back when it is exactly one datum, else keep the text. */
    case 'result': { try { const xs = L.readAll(text); if (xs.length === 1) return xs[0]; } catch (e) { /* not Scheme */ } return text; }
    case 'text': return text;
    default: throw new S.SchemeError('error', `%babel-data: unknown kind ${kind}`, []);
  }
}

/* ---------- results ---------- */
/* A result fence with a delimiter longer than any possible closing fence in the payload. */
function resultText(id: string | null, text: string, error: boolean, image = false): string {
  const marker = id?.includes('`') ? '~' : '`';
  let run = 2;
  for (const m of text.matchAll(marker === '`' ? /^ {0,3}(`+)/gm : /^ {0,3}(~+)/gm)) run = Math.max(run, m[1].length);
  const fence = marker.repeat(run + 1);
  const of = !id ? '' : `of=${/[\s{}"'\\]/.test(id) ? '"' + id.replace(/["\\]/g, '\\$&') + '"' : id}`;
  const attrs = [of, error ? 'error' : image ? 'image' : ''].filter(Boolean).join(' ');
  return `${fence}result${attrs ? ` {${attrs}}` : ''}\n${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${fence}\n`;
}

/* ---------- tangle ---------- */
function tangleName(b: Block, base: string) {
  const t = b.attrs.tangle;
  return t === undefined || t === 'no' ? null :
    t === true || t === 'yes' ? `${base}.${TANGLE_EXT[b.lang] || b.lang || 'txt'}` : t;
}
function tangleTargetNames(parsed: Parsed, base: string): string[] {
  const names = new Set<string>();
  for (const b of parsed.blocks) {
    const name = tangleName(b, base);
    if (name !== null) names.add(name);
  }
  return [...names];
}
function runAt(runs: BabelTangleRun[], pos: number) {
  let lo = 0, hi = runs.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (runs[mid].to <= pos) lo = mid + 1; else hi = mid;
  }
  return lo;
}
const sourceGap = (run: BabelTangleRun, offset: number) => run.origin + (run.kind === 'literal' ? offset - run.from : 0);

// The same stream writes explicit exports and previews; source maps never decide output bytes.
function renderTargets(parsed: Parsed, base: string, maps?: BodyMaps): BabelTangleOutput[] {
  const files = new Map<string, { text: string; runs: BabelTangleRun[]; last: Block }>();
  for (const b of parsed.blocks) {
    const name = tangleName(b, base);
    if (name === null) continue;
    const existing = files.get(name), file = existing ?? { text: '', runs: [], last: b };
    if (existing) {
      if (maps) addRun(file.runs, file.text.length, file.text.length + 2, b.begin, b.begin, 'generated');
      file.text += '\n\n';
      file.last = b;
    } else files.set(name, file);
    const bodyRuns = maps?.get(b.begin);
    const emit: Emit = (s, offset, kind) => {
      const at = file.text.length;
      file.text += s;
      if (!bodyRuns || !s.length) return;
      let i = runAt(bodyRuns, offset);
      if (kind !== 'literal') {
        addRun(file.runs, at, at + s.length, sourceGap(bodyRuns[i], offset), b.begin, kind);
        return;
      }
      const limit = offset + s.length;
      for (let p = offset; p < limit; i++) {
        const r = bodyRuns[i], end = Math.min(r.to, limit);
        addRun(file.runs, at + (p - offset), at + (end - offset), sourceGap(r, p), b.begin, b.closed ? r.kind : 'generated');
        p = end;
      }
    };
    if (nowebOn(b, NOWEB_TANGLE)) emitExpanded(parsed, b, 0, new Set(), emit);
    else emit(b.body, 0, 'literal');
  }
  return Array.from(files, ([name, { text, runs, last }]) => {
    let end = text.length;
    while (end && text.charCodeAt(end - 1) === 10) end--;
    if (maps) {
      let origin = last.fence?.end ?? last.bodyEnd, block = last.begin;
      if (end < text.length) {
        const i = runAt(runs, end), r = runs[i];
        origin = sourceGap(r, end); block = r.block;
        runs.length = i + (end !== r.from ? 1 : 0);
        r.to = end;
      }
      addRun(runs, end, end + 1, origin, block, 'generated');
    }
    return { name, text: text.slice(0, end) + '\n', runs };
  });
}
function tangleProjection(text: string, base: string, onParsed?: (parsed: Parsed) => void): BabelTangleOutput[] {
  const maps: BodyMaps = new Map(), parsed = parse(text, maps);
  const outputs = renderTargets(parsed, base, maps);
  onParsed?.(parsed);
  return outputs;
}
function tangleFiles(parsed: Parsed, base: string): [string, string][] {
  return renderTargets(parsed, base).map(({ name, text }) => [name, text]);
}

function babelTanglePlan({ text, base }: BabelTangleArgs): BabelTanglePlan {
  try { return { files: tangleFiles(parse(text), base) }; }
  catch (e) { if (e instanceof BabelError) return { error: e.message }; throw e; }
}

/* ---------- Scheme ---------- */
function blockToScheme<V>(S: BabelScheme<V>, parsed: Parsed, b: Block): V {
  const pair = (k: string, v: BabelValue<V>) => S.cons(S.intern(k), v);
  let code: string | false, codeError: string | false = false;
  try { code = executionCode(parsed, b); }
  catch (e) { if (!(e instanceof BabelError)) throw e; code = false; codeError = e.message; }
  const r = b.result;
  const result = r ? S.listOf([pair('begin', r.begin + 1), pair('end', r.end + 1), pair('text', r.text), pair('error', r.error), pair('image', !!r.image)]) : false;
  return S.listOf([
    pair('kind', S.intern(b.kind)), pair('lang', b.lang), pair('id', b.id === null ? false : b.id),
    pair('begin', b.begin + 1), pair('end', b.end + 1), pair('line', b.line),
    pair('body', b.body), pair('code', code), pair('code-error', codeError),
    pair('attrs', S.listOf(Object.entries(b.attrs).map(([k, v]) => S.cons(k, v)))),
    pair('vars', S.listOf(b.vars.map(([n, ref]) => S.cons(n, ref)))),
    pair('result', result),
  ]);
}
function install<V>(L: BabelLisp<V>, where?: 'server') {
  const S = L.S;
  const D = (name: string, args: string, doc: string, fn: (args: V[]) => BabelValue<V>) => {
    const f = L.D(name, args, doc, fn);
    if (where) f.where = where;
  };
  D('%babel-document', 'text', 'The default environment (#f: none) paired with the fenced blocks of Markdown TEXT, as alists with their results.', ([text]) => {
    const parsed = parse(S.str(text, '%babel-document'));
    return S.cons(parsed.environment ?? false, S.listOf(parsed.blocks.map(b => blockToScheme(S, parsed, b))));
  });
  D('%babel-data', 'kind text', 'TEXT as Scheme data: KIND json, csv, tsv, sexp, result (a written value read back when it is one datum) or text.', ([kind, text]) =>
    dataValue(S, L, kind instanceof S.Sym ? kind.name : S.str(kind, '%babel-data'), S.str(text, '%babel-data')));
  D('%babel-result-text', 'id payload error &optional image', 'A Markdown result fence for ID (#f: none) with the string PAYLOAD.', ([id, payload, error, image]) =>
    resultText(L.absent(id) ? null : S.str(id, '%babel-result-text'), S.str(payload, '%babel-result-text'), S.truthy(error), !L.absent(image) && S.truthy(image)));
}

return { parse, resultText, expand, executionCode, tangleFiles, tangleTargetNames, tangleProjection, delimited, markdownAttrs, babelTanglePlan, install,
  fenceCandidate, fenceDelimiters, fenceInfo, fenceLinePrefix, fenceBodySpan, fenceContentEnd,
  frontMatterFrom, hasFrontMatterOpener, hasFrontMatterCloser };
})();
