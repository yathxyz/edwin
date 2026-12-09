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
const FENCE_RUN = /(`{3,}|~{3,})/;
const FENCE_PREFIX = /^ {0,3}(`{3,}|~{3,})/;
function fenceCandidate(line: string, pos: number, markdown?: RegExp): BabelFenceCandidate | null {
  const m = (markdown ?? FENCE_PREFIX).exec(line), run = m && FENCE_RUN.exec(m[0]);
  if (!m || !run) return null;
  const indent = m.index + run.index, ch = run[0][0];
  let end = indent + run[0].length;
  while (line[end] === ch) end++;
  const tail = line.slice(end);
  return { pos, indent, ch, len: end - indent, open: ch === '~' || !tail.includes('`'),
    close: markdown ? !/\S/.test(tail) : /^[ \t]*$/.test(tail) };
}
function fenceDelimiters(candidates: Iterable<BabelFenceCandidate>, from: number) {
  const list: BabelFenceCandidate[] = [];
  let open: BabelFenceCandidate | null = null;
  for (const f of candidates) {
    if (f.pos < from) continue;
    if (open) {
      if (!f.close || f.ch !== open.ch || f.len < open.len) continue;
      open = null;
    } else {
      if (!f.open) continue;
      open = f;
    }
    list.push(f);
  }
  return list;
}
function fenceInfo(line: string, { indent, len }: BabelFenceCandidate) {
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
function fenceBodySpan(text: BabelFenceText, open: number, close: number, start: number, lang: string, opener: BabelFenceCandidate, closer: BabelFenceCandidate): EdFenceBody {
  const end = fenceContentEnd(text, start, close), openToken = open + opener.indent, closeToken = close + closer.indent;
  return { open, close, start, end, lang, terminator: text.slice(end, close),
    openToken, openTokenEnd: openToken + opener.len, closeToken, closeTokenEnd: closeToken + closer.len };
}
/* Babel's YAML envelope, allowing either --- or ... and only when closed. */
function frontMatterFrom(text: BabelFenceText) {
  if (text.slice(0, 3) !== '---') return 0;
  let cr = text.indexOf('\r'), lf = text.indexOf('\n');
  for (let pos = 0;;) {
    const end = Math.min(cr < 0 ? text.length : cr, lf < 0 ? text.length : lf);
    const next = end === text.length ? end : end + (cr === end && lf === end + 1 ? 2 : 1);
    const line = text.slice(pos, end);
    if (pos === 0 && !/^---[ \t]*$/.test(line)) return 0;
    if (pos !== 0 && /^(---|\.\.\.)[ \t]*$/.test(line)) return next;
    if (end === text.length) return 0;
    if (cr >= 0 && cr < next) cr = text.indexOf('\r', next);
    if (lf >= 0 && lf < next) lf = text.indexOf('\n', next);
    pos = next;
  }
}
function* lineCandidates(lines: Line[], from: number) {
  for (let i = from; i < lines.length; i++) {
    const f = fenceCandidate(lines[i].text, i);
    if (f) yield f;
  }
}
function parse(text: string): Parsed {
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
  const fences = fenceDelimiters(lineCandidates(ls, first), first);
  for (let k = 0; k < fences.length; k += 2) {
    const opener = fences[k], closer = fences[k + 1], { pos: i, indent } = opener, j = closer?.pos ?? ls.length;
    const a = fenceInfo(ls[i].text, opener), { lang } = a;
    if (!lang) continue;
    const closed = j < ls.length, end = closed ? ls[j].next : text.length;
    const deindent = indent ? new RegExp(`^ {0,${indent}}`) : null;
    const body = ls.slice(i + 1, j).map(l => deindent ? l.text.replace(deindent, '') : l.text).join('\n');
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
/* The body of B with every <<name>> replaced by the bodies of the blocks named name (or whose noweb-ref is
   name), expanded in turn; a reference's line prefix is repeated on each line it brings in. */
const expanded = new WeakMap<Parsed, Map<Block, string>>();   // a block expands the same wherever it is referenced
function expand(parsed: Parsed, b: Block, depth = 0, seen: Set<Block> = new Set()): string {
  if (depth > NOWEB_DEPTH) throw new BabelError('noweb references nest too deep');
  if (seen.has(b)) throw new BabelError(`noweb reference cycle through ${b.id || 'the block at line ' + b.line}`);
  let memo = expanded.get(parsed);
  if (!memo) expanded.set(parsed, memo = new Map());
  const done = memo.get(b);
  if (done !== undefined) return done;
  seen.add(b);
  try {
    /* Each reference on a line expands in place; its prefix is the line's text before it. */
    const out = b.body.split('\n').map(line => line.replace(/<<([^<>\s()]+)>>/g, (all, ref: string, at: number) => {
      const parts = parsed.blocks.filter(x => x.id === ref || x.attrs['noweb-ref'] === ref);
      if (!parts.length) throw new BabelError(`noweb: no block named ${ref}`);
      const pre = line.slice(0, at);
      return parts.map(x => expand(parsed, x, depth + 1, seen)).join('\n').split('\n').join('\n' + pre);
    })).join('\n');
    if (out.length > NOWEB_MAX) throw new BabelError(`noweb: ${b.id || 'the block at line ' + b.line} expands past ${NOWEB_MAX} characters`);
    memo.set(b, out);
    return out;
  } finally { seen.delete(b); }
}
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
/* Files the blocks of PARSED tangle to: [path as written (relative to the note), text]; BASE names tangle=yes. */
function tangleFiles(parsed: Parsed, base: string): [string, string][] {
  const files = new Map<string, string[]>();
  for (const b of parsed.blocks) {
    const t = b.attrs.tangle;
    if (t === undefined || t === 'no') continue;
    const p = t === true || t === 'yes' ? `${base}.${TANGLE_EXT[b.lang] || b.lang || 'txt'}` : t;
    if (!files.has(p)) files.set(p, []);
    files.get(p)!.push(nowebOn(b, NOWEB_TANGLE) ? expand(parsed, b) : b.body);
  }
  return [...files].map(([p, parts]) => [p, parts.join('\n\n').replace(/\n*$/, '\n')]);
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

return { parse, resultText, expand, executionCode, tangleFiles, delimited, markdownAttrs, babelTanglePlan, install,
  fenceCandidate, fenceDelimiters, fenceInfo, fenceBodySpan, fenceContentEnd, frontMatterFrom };
})();
