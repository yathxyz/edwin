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
/* tangle=yes names the file after the note, with this extension per language, else the language's name (as Org has it: .bash, .zsh). */
const TANGLE_EXT: Record<string, string> = { scheme: 'scm', 'emacs-lisp': 'el', elisp: 'el', sh: 'sh', python: 'py', javascript: 'js', js: 'js', json: 'json', csv: 'csv', tsv: 'tsv', sexp: 'sexp' };
/* noweb values that expand references when a block runs, and when it is tangled. */
const NOWEB_EVAL = new Set(['yes', 'eval', 'no-export', 'strip-export', 'strip-tangle']);
const NOWEB_TANGLE = new Set(['yes', 'tangle', 'no-export', 'strip-export']);
const NOWEB_DEPTH = 64, NOWEB_MAX = 4 * 1024 * 1024;
const INDEX_UNITS = 16 * 1024 * 1024, INDEX_ROWS = 256 * 1024;
const OUTPUT_UNITS = 16 * 1024 * 1024, WORK_UNITS = 64 * 1024 * 1024;

class BabelError extends Error {}

/* ---------- lines ---------- */
interface Line { text: string; start: number; next: number }
function linesOf(text: string, bounded = false): Line[] {
  if (bounded && text.length > INDEX_UNITS) throw new BabelError('Tangle note exceeds index size limit');
  const out: Line[] = [];
  let pos = 0;
  const newline = /\r\n?|\n/g;
  for (let m; (m = newline.exec(text));) {
    if (bounded && out.length >= INDEX_ROWS) throw new BabelError('Tangle note exceeds index row limit');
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
/* The blanks at the start of ROW that take up at most COLUMNS, as [LENGTH, COLUMNS]. A tab reaches to the next multiple of
   eight, as Org counts, and one that reaches too far is left out. */
function indentation(row: string, columns: number): [number, number] {
  let at = 0, column = 0;
  for (; row[at] === ' ' || row[at] === '\t'; at++) {
    const next = row[at] === ' ' ? column + 1 : (column | 7) + 1;
    if (next > columns) break;
    column = next;
  }
  return [at, column];
}
// Planning needs delimiter and header identities for every block, but only
// selected bodies (and their named dependencies) need decoding or source maps.
function bodyReader(text: string, ls: Line[], i: number, j: number, closed: boolean, maps: BodyMaps | undefined,
    prefix: string, quotePadding?: readonly number[], org = false) {
  let saved: string | undefined;
  return () => {
    if (saved !== undefined) return saved;
    const bodyRows: string[] = [], runs: BabelTangleRun[] | undefined = maps && [];
    let offset = 0, indent = Infinity;
    if (org) for (let k = i + 1; k < j; k++) {
      const [first, columns] = indentation(ls[k].text, Infinity);
      if (first < ls[k].text.length) indent = Math.min(indent, columns);
      if (!indent) break;
    }
    for (let k = i + 1; k < j; k++) {
      const row = ls[k];
      const skip = org ? indentation(row.text, indent)[0] : fenceLinePrefix(row.text, prefix, 0, quotePadding) ?? 0;
      // Org quotes an outline/directive marker with a comma, after the row's indentation.
      const quoted = org ? /^([ \t]*),+(?:\*|#\+)/.exec(row.text) : null, comma = quoted ? quoted[1].length : skip;
      const padding = row.text.slice(skip, comma), content = row.text.slice(quoted ? comma + 1 : skip);
      bodyRows.push(padding + content);
      if (!runs) continue;
      addRun(runs, offset, offset += padding.length, row.start + skip, ls[i].start, 'literal');
      addRun(runs, offset, offset += content.length, row.start + row.text.length - content.length, ls[i].start, 'literal');
      if (k + 1 < j) {
        const eol = row.start + row.text.length;
        addRun(runs, offset, offset + 1, eol, ls[i].start,
          closed && !prefix && !(org && indent) && text.charCodeAt(eol) === 10 ? 'literal' : 'generated');
        offset++;
      }
    }
    if (runs) maps!.set(ls[i].start, runs);
    return saved = bodyRows.join('\n');
  };
}
function parse(text: string, bodyMaps?: BodyMaps, planOnly = false): Parsed {
  const ls = linesOf(text, planOnly || !!bodyMaps);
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
    if (!lang || planOnly && lang === 'result') continue;
    const closed = closer !== null, end = closed ? ls[j].next : ls[j]?.start ?? text.length;
    const read = bodyReader(text, ls, i, j, closed, a.attrs.tangle !== undefined ? bodyMaps : undefined,
      opener.prefix, opener.quotePadding);
    const begin = ls[i].start, bodyStart = ls[i].next, bodyEnd = closed ? ls[j].start : end;
    if (lang === 'result') {
      const error = a.attrs.error !== undefined;
      const result: Result = { begin, end, text: read(), error, of: typeof a.attrs.of === 'string' ? a.attrs.of : null };
      if (!error && a.attrs.image === true) {
        result.image = true;
        if (closed && j === i + 2) result.bodyStart = bodyStart;
      }
      results.push(result);
    } else {
      const attrs = environment === null ? a.attrs : { env: environment, ...a.attrs };
      blocks.push({ kind: DATA_LANGS.has(lang) ? 'data' : 'src', lang, id: a.id, attrs, vars: a.vars,
        begin, headerStart: begin, end, line: i + 1, bodyStart, bodyEnd, closed, get body() { return read(); }, result: null,
        fence: closer ? fenceBodySpan(text, begin, bodyEnd, bodyStart, lang, opener, closer) : null });
    }
  }
  attach(text, blocks, results);
  return { blocks, results, environment };
}

/* Keywords that attach to the element below them. */
const ORG_AFFILIATED = /^[ \t]*#\+(name|headers?|(?:caption|results?)(?:\[.*\])?|data|label|plot|resname|source|srcname|tblname|attr_[a-z0-9_-]+):(.*)$/i;
/* Blocks whose text is not read as Org; source inside any other block is exported. */
const ORG_VERBATIM = new Set(['comment', 'example', 'export', 'verse']);
/* Whether a heading's subtree is not exported, by Org's own reading of a heading: it starts with stars and a space, and TODO
   holds the file's keywords for a task. */
function orgInactive(heading: string, todo: ReadonlySet<string>) {
  let title = heading.replace(/^\*+[ \t]+/, '');
  const word = title.split(' ', 1)[0];
  if (todo.has(word)) title = title.slice(word.length).trimStart();
  return /^(?:.*?\[#(?:[A-Za-z]|[1-5]?\d|6[0-4])\] ?)?COMMENT(?: |$)/.test(title) ||
    !!/^\*+ (?:.*[ \t])?:([\p{L}\p{M}\p{N}_@#%:]+):[ \t]*$/u.exec(heading)?.[1].split(':').includes('ARCHIVE');
}
const orgEnd = (row: string) => /^([ \t]*)#\+end_([a-z0-9_-]+)[ \t]*$/i.exec(row);
// Org is a tangle-only format. Never pass these blocks to the Markdown
// execution reader. The supported header subset describes literal output;
// reject other semantics on use, not while discovering unrelated targets.
function parseOrg(text: string, maps?: BodyMaps): Parsed {
  const ls = linesOf(text, true), blocks: Block[] = [];
  const globalHeaders = new Set<string>(), subtreeHeaders = new Set<string>(), scopes: [number, string][] = [];
  const unclosed = new Map<string, number>(); // by type, the row up to which no closer was found
  // A #+TODO: row below a heading counts for it too, so headings are judged when all rows are read.
  const headings: [number, string][] = [], under: number[] = [], todo: string[] = [];
  let id: string | null = null, header = '', headerStart: number | undefined, level = 0, drawer = false;
  for (let i = 0; i < ls.length; i++) {
    const row = ls[i].text, affiliated = ORG_AFFILIATED.exec(row);
    if (affiliated) {
      const key = affiliated[1].toLowerCase(), value = affiliated[2].trim();
      headerStart ??= ls[i].start;
      if (key === 'name') id = value || null;
      else if (key === 'header' || key === 'headers') header += ' ' + value;
      continue;
    }
    const open = /^([ \t]*)#\+begin_([a-z0-9_-]+)(?:[ \t]+(.*))?[ \t]*$/i.exec(row), type = open?.[2].toLowerCase();
    if (!open || type !== 'src') {
      id = null; header = ''; headerStart = undefined;
      const heading = /^(\*+) /.exec(row);
      if (type && ORG_VERBATIM.has(type) && i >= (unclosed.get(type) ?? 0)) {
        // Only a closed block hides its text, and a heading ends every block.
        let j = i + 1, closed = false;
        for (; j < ls.length && !closed && !/^\*+ /.test(ls[j].text); j++) closed = orgEnd(ls[j].text)?.[2].toLowerCase() === type;
        if (closed) i = j - 1; else unclosed.set(type, j);
      } else if (heading) {
        level = heading[1].length; drawer = false;
        headings.push([level, row]);
        while (scopes.length && scopes[scopes.length - 1][0] >= level) subtreeHeaders.delete(scopes.pop()![1]);
      } else if (/^[ \t]*:properties:[ \t]*$/i.test(row)) drawer = true;
      else if (/^[ \t]*:end:[ \t]*$/i.test(row)) drawer = false;
      else {
        const keywords = /^[ \t]*#\+(?:seq_|typ_)?todo:(.*)$/i.exec(row);
        if (keywords) todo.push(...keywords[1].split(/[\s|]+/).map(w => w.replace(/\(.*\)$/, '')));
        const fileProp = /^[ \t]*#\+property:\s+header-args(?::([^:\s+]+))?\+?(?:\s|$)/i.exec(row);
        const prop = fileProp ?? (drawer ? /^[ \t]*:header-args(?::([^:\s+]+))?\+?:(?:\s|$)/i.exec(row) : null);
        if (prop) {
          const lang = (prop[1] ?? '').toLowerCase();
          if (fileProp || !level) globalHeaders.add(lang);
          else if (!subtreeHeaders.has(lang)) { subtreeHeaders.add(lang); scopes.push([level, lang]); }
        }
      }
      continue;
    }
    let j = i + 1, closer: RegExpExecArray | null = null;
    // A heading ends every block, so the closer of a later one is not taken for the closer of this.
    for (; j < ls.length && !closer && !/^\*+ /.test(ls[j].text); j++) {
      const end = orgEnd(ls[j].text);
      if (end?.[2].toLowerCase() === type) closer = end;
    }
    if (closer) j--;
    const info = /^([^ \t]+)(.*)$/.exec(open[3] ?? '');
    if (info) {
      const lang = info[1].toLowerCase(), attrs: Record<string, AttrValue> = Object.create(null);
      let error = closer ? '' : 'Unclosed Org source block (a heading ends it; code has ,* there)';
      if (subtreeHeaders.has('') || subtreeHeaders.has(lang)) error = 'Unsupported inherited Org header arguments';
      const words = tokens(info[2] + ' ' + header); // a #+header: row counts more than the block's own row
      for (let n = 0; n < words.length;) {
        const key = words[n++].toLowerCase(), raw = words[n];
        if (!key.startsWith(':') || !raw || raw.startsWith(':')) { error = `Unsupported Org header ${key}`; continue; }
        n++;
        const val = unquote(raw);
        if (key === ':tangle' || key === ':noweb-ref') {
          if (!val || /^[('`]/.test(val)) error = `Unsupported Org expression in ${key}`;
        } else if (key === ':eval' ? !/^(?:no|never|never-export)$/i.test(val) :
            key !== ':noweb' || !/^(?:yes|no|tangle|no-export|strip-export|eval|strip-tangle)$/i.test(val))
          error = `Unsupported Org header ${key} ${raw}`;
        attrs[key.slice(1)] = val;
      }
      const begin = ls[i].start, bodyStart = ls[i].next, bodyEnd = ls[j]?.start ?? text.length;
      const end = closer ? ls[j].next : bodyEnd, contentEnd = fenceContentEnd(text, bodyStart, bodyEnd);
      const openToken = begin + open[1].length, closeToken = bodyEnd + (closer?.[1].length ?? 0);
      const read = bodyReader(text, ls, i, j, !!closer, attrs.tangle === undefined ? undefined : maps, '', undefined, true);
      under.push(headings.length - 1);
      blocks.push({ lang, id, attrs, vars: [], kind: 'src', line: i + 1, begin, headerStart: headerStart ?? begin, end, bodyStart, bodyEnd, closed: !!closer, result: null,
        fence: closer ? { open: begin, close: bodyEnd, start: bodyStart, end: contentEnd, lang, prefix: '', minIndent: 0,
          terminator: text.slice(contentEnd, bodyEnd), openToken, openTokenEnd: openToken + '#+begin_src'.length,
          closeToken, closeTokenEnd: closeToken + '#+end_src'.length } : null,
        get body() {
          if (error || globalHeaders.has('') || globalHeaders.has(lang)) throw new BabelError(error || 'Unsupported inherited Org header arguments');
          return read();
        } });
    }
    id = null; header = ''; headerStart = undefined; i = closer ? j : j - 1;
  }
  const words = new Set(todo.length ? todo : ['TODO', 'DONE']);
  let inactive = 0; // the level of the COMMENT or ARCHIVE subtree, which Org does not export
  const off = headings.map(([depth, row]) => {
    if (depth <= inactive) inactive = 0;
    if (!inactive && orgInactive(row, words)) inactive = depth;
    return inactive > 0;
  });
  blocks.forEach((b, k) => { if (off[under[k]]) delete b.attrs.tangle; });
  return { blocks, results: [], environment: null };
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
interface Budget { work: number; output: number; memo: Map<Block, Expansion>; org: boolean }
const budgetFor = (org: boolean, limits?: BabelTangleLimits): Budget => ({
  work: Math.min(limits?.work ?? WORK_UNITS, WORK_UNITS), output: Math.min(limits?.outputUnits ?? OUTPUT_UNITS, OUTPUT_UNITS),
  memo: new Map(), org,
});
function charge(budget: Budget, n: number) {
  if ((budget.work -= n) < 0) throw new BabelError('Tangle expansion exceeds aggregate work limit');
}
function reserve(budget: Budget, n: number) {
  if ((budget.output -= n) < 0) throw new BabelError('Tangle exceeds aggregate output limit');
}
const expanded = new WeakMap<Parsed, Map<Block, Expansion>>();
const references = new WeakMap<Parsed, Map<string, Block[]>>();
function namesOf(parsed: Parsed) {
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
  return names;
}
function named(parsed: Parsed, ref: string) {
  const parts = namesOf(parsed).get(ref);
  if (!parts) throw new BabelError(`noweb: no block named ${ref}`);
  return parts;
}
function emitExpanded(parsed: Parsed, b: Block, depth: number, seen: Set<Block>, emit: Emit, budget?: Budget): number {
  if (depth > NOWEB_DEPTH) throw new BabelError('noweb references nest too deep');
  if (budget) charge(budget, 1 + b.bodyEnd - b.bodyStart);
  if (seen.has(b)) throw new BabelError(`noweb reference cycle through ${b.id || 'the block at line ' + b.line}`);
  seen.add(b);
  try {
    let length = 0, height = 0;
    const put: Emit = (s, at, kind) => {
      if (!s.length) return;
      length += s.length;
      if (length > NOWEB_MAX) throw new BabelError(`noweb: ${b.id || 'the block at line ' + b.line} expands past ${NOWEB_MAX} characters`);
      if (budget) charge(budget, s.length);
      emit(s, at, kind);
    };
    const body = b.body, re = budget?.org ? /<<([^<>\r\n]+)>>/g : /<<([^<>\s()]+)>>/g;
    let start = 0, line = 0, lf = body.indexOf('\n');
    for (let m; (m = re.exec(body));) {
      if (budget?.org) {
        if (/[()]/.test(m[1])) throw new BabelError('Unsupported evaluating Org noweb call');
        if (/\s/.test(m[1]) && !namesOf(parsed).has(m[1])) continue; // `a<<1 + b>>c` is code
      }
      while (lf >= 0 && lf < m.index) { line = lf + 1; lf = body.indexOf('\n', line); }
      put(body.slice(start, m.index), start, 'literal');
      const parts = named(parsed, m[1]);
      let prefix: string | undefined;
      for (let i = 0; i < parts.length; i++) {
        if (budget) charge(budget, 1); // Empty repeated references still cost work.
        const part = expandedBlock(parsed, parts[i], depth + 1, seen, budget);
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
function expandedBlock(parsed: Parsed, b: Block, depth: number, seen: Set<Block>, budget?: Budget): Expansion {
  let memo = budget?.memo ?? expanded.get(parsed);
  if (!memo) expanded.set(parsed, memo = new Map());
  const done = memo.get(b);
  if (done) {
    if (depth + done.height > NOWEB_DEPTH) throw new BabelError('noweb references nest too deep');
    return done;
  }
  let text = '';
  const height = emitExpanded(parsed, b, depth, seen, s => { text += s; }, budget);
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
// This predicate consumes the original header operand, before any adapter may resolve it.
// In particular a network or device namespace must never become a local path by normalization.
function literalTanglePath(name: string): boolean {
  return !!name && !/[~\\$\x00-\x1f\x7f*?{}[\]<>]|%[^%/]+%/.test(name) &&
    !/^(?:\/\/|\/[\w+-]+:|[\w+.-]+:\/\/|[a-z]:(?!\/))|\/$|(?:^|\/)(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[0-9¹²³]) *(?:[./]|$)/i.test(name);
}
// A missing entry has no inode. Err on the side of refusing case/Unicode aliases
// even on a case-sensitive filesystem rather than let the second create replace the first.
const missingTangleKey = (canonical: string) => 'missing:' + canonical.normalize('NFKC').toUpperCase().normalize('NFC');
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
function renderTarget(parsed: Parsed, name: string, blocks: Block[], budget: Budget, maps?: BodyMaps, limits?: BabelTangleLimits): BabelTangleOutput {
  let text = '', occurrences = 0, generated = 0;
  const runs: BabelTangleRun[] = [];
  function run(from: number, to: number, origin: number, block: number, kind: BabelTangleRun['kind']) {
    const count = runs.length;
    if (kind !== 'literal' && (generated += to - from) > (limits?.literalUnits ?? Infinity))
      throw new BabelError('Too much excerpt list literal text');
    addRun(runs, from, to, origin, block, kind);
    if (runs.length !== count && (runs.length > (limits?.pieces ?? Infinity) ||
        kind === 'literal' && ++occurrences > (limits?.occurrences ?? Infinity)))
      throw new BabelError('Tangle exceeds excerpt piece or occurrence limit');
  }
  for (let k = 0; k < blocks.length; k++) {
    const b = blocks[k];
    if (k) {
      reserve(budget, 2);
      if (maps) run(text.length, text.length + 2, b.begin, b.begin, 'generated');
      text += '\n\n';
    }
    const emit: Emit = (s, offset, kind) => {
      if (!s.length) return;
      reserve(budget, s.length);
      const at = text.length;
      const bodyRuns = maps?.get(b.begin);
      if (bodyRuns) {
        let i = runAt(bodyRuns, offset);
        if (kind !== 'literal') run(at, at + s.length, sourceGap(bodyRuns[i], offset), b.begin, kind);
        else {
          const limit = offset + s.length;
          for (let p = offset; p < limit; i++) {
            const r = bodyRuns[i], end = Math.min(r.to, limit);
            run(at + (p - offset), at + (end - offset), sourceGap(r, p), b.begin, b.closed ? r.kind : 'generated');
            p = end;
          }
        }
      }
      text += s;
    };
    if (nowebOn(b, NOWEB_TANGLE)) emitExpanded(parsed, b, 0, new Set(), emit, budget);
    else {
      charge(budget, 1 + b.bodyEnd - b.bodyStart);
      emit(b.body, 0, 'literal');
    }
  }
  let end = text.length;
  while (end && text.charCodeAt(end - 1) === 10) end--;
  if (end === text.length) reserve(budget, 1);
  if (maps) {
    const last = blocks[blocks.length - 1];
    let origin = last.fence?.end ?? last.bodyEnd, block = last.begin;
    if (end < text.length) {
      const i = runAt(runs, end), r = runs[i];
      origin = sourceGap(r, end); block = r.block;
      for (let k = i; k < runs.length; k++)
        if (runs[k].kind !== 'literal') generated -= runs[k].to - Math.max(end, runs[k].from);
      runs.length = i + (end !== r.from ? 1 : 0);
      r.to = end;
    }
    run(end, end + 1, origin, block, 'generated');
  }
  return { name, text: text.slice(0, end) + '\n', runs };
}
function targetIndex(parsed: Parsed, base: string, org: boolean, maps?: BodyMaps) {
  const groups = new Map<string, Block[]>();
  for (const b of parsed.blocks) {
    const name = tangleName(b, base);
    if (name === null) continue;
    const group = groups.get(name);
    if (group) group.push(b); else groups.set(name, [b]);
  }
  return {
    names: [...groups.keys()],
    blocks: (name: string) => groups.get(name) ?? [],
    project(name: string, limits?: BabelTangleLimits) {
      const group = groups.get(name);
      return group && renderTarget(parsed, name, group, budgetFor(org, limits), maps, limits);
    },
    all() {
      const budget = budgetFor(org);
      return Array.from(groups, ([name, group]) => renderTarget(parsed, name, group, budget, maps));
    },
  };
}
interface TangleDocument { parsed: Parsed; org: boolean; maps?: BodyMaps }
function tangleDocument(text: string, org: boolean, maps?: BodyMaps): TangleDocument {
  return { parsed: org ? parseOrg(text, maps) : parse(text, maps, true), org, maps };
}
const isOrg = (name?: string) => /\.org$/i.test(name ?? '');
function tangleIndex(text: string, base: string, sourceName?: string): BabelTangleIndex {
  const { parsed, org, maps } = tangleDocument(text, isOrg(sourceName), new Map());
  return targetIndex(parsed, base, org, maps);
}
interface IndexedRevision { ver: number; rope: object; doc: TangleDocument; base: string; index: BabelTangleIndex }
const indexed = new WeakMap<BabelNoteSnapshot, IndexedRevision>();
// Bound private state per source, even if undo history retains old operation arrays.
const drafts = new WeakMap<BabelNoteSnapshot, { ops: readonly unknown[]; text: string; snapshot: IndexedRevision }>();
function tangleSourceIndex(note: BabelNoteSnapshot, base: string, ops?: readonly unknown[], draft?: string): BabelTangleIndex {
  const org = isOrg(note.file ?? note.name);
  let cached = indexed.get(note);
  if (draft !== undefined || !cached || cached.ver !== note.ver || cached.rope !== note.rope || cached.doc.org !== org) {
    const text = draft ?? note.text, prepared = ops && drafts.get(note);
    // Never adopt a private guess on an equal version or batch identity alone.
    // The verified note is read only once, regardless of the number of views.
    if (draft === undefined && prepared && prepared.ops === ops && prepared.text === text && prepared.snapshot.doc.org === org) {
      cached = { ...prepared.snapshot, ver: note.ver, rope: note.rope };
    } else {
      const doc = tangleDocument(text, org, new Map());
      cached = { doc, ver: note.ver, rope: note.rope, base, index: targetIndex(doc.parsed, base, org, doc.maps) };
    }
    if (draft === undefined) { indexed.set(note, cached); drafts.delete(note); }
    else if (ops) drafts.set(note, { ops, text, snapshot: cached });
  }
  if (cached.base !== base) {
    cached.base = base;
    cached.index = targetIndex(cached.doc.parsed, base, org, cached.doc.maps);
  }
  return cached.index;
}
function tangleProjection(text: string, base: string, onParsed?: (parsed: Parsed) => void): BabelTangleOutput[] {
  const maps: BodyMaps = new Map(), parsed = parse(text, maps);
  const outputs = targetIndex(parsed, base, false, maps).all();
  onParsed?.(parsed);
  return outputs;
}
function tangleFiles(parsed: Parsed, base: string): [string, string][] {
  return targetIndex(parsed, base, false).all().map(({ name, text }) => [name, text]);
}

function babelTanglePlan({ text, base, sourceName }: BabelTangleArgs): BabelTanglePlan {
  try {
    const { parsed, org } = tangleDocument(text, isOrg(sourceName));
    return { files: targetIndex(parsed, base, org).all().map(({ name, text }) => [name, text]) };
  }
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

return { parse, resultText, expand, executionCode, tangleFiles, tangleTargetNames, tangleProjection, literalTanglePath, missingTangleKey, delimited, markdownAttrs, babelTanglePlan, install,
  tangleIndex, tangleSourceIndex,
  fenceCandidate, fenceDelimiters, fenceInfo, fenceLinePrefix, fenceBodySpan, fenceContentEnd,
  frontMatterFrom, hasFrontMatterOpener, hasFrontMatterCloser };
})();
