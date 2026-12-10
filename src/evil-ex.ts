/* Lmacs Evil, part two: Vim regular expressions, / and ? search, and the : command line.
   Ex commands are looked up in the Lisp alist evil-ex-commands, so evil.el and init.el can add more. */
// Vim's line separator is LF or CRLF, not each UTF-16 unit of CRLF or
// JavaScript's other line terminators. These atoms also describe the small
// deterministic fragments that the search engine can run on the editor thread.
const EdVimRegexAtoms = (() => {
  const keyword = '[\\p{L}\\p{N}_]';
  const wordStart = `(?<!${keyword})(?=${keyword})`, wordEnd = `(?<=${keyword})(?!${keyword})`;
  const lineStart = '(?:^|(?<=\\n))', lineEnd = '(?:$|(?=\\r\\n)|(?<!\\r)(?=\\n))';
  const newline = '(?:\\r\\n|(?<!\\r)\\n)', guard = '(?!\\r?\\n)';
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const guarded = new RegExp(escape('(?:') + '(?:' + escape(newline + '|') + ')?' + escape(guard) +
    String.raw`\[(?:\\[\s\S]|[^\]\\])*\]\)`, 'y');
  const assertions = [lineStart, lineEnd, wordStart, wordEnd];
  return {
    keyword, wordStart, wordEnd, lineStart, lineEnd, newline,
    lineAtom: (atom: string, multiline: boolean) => `(?:${multiline ? newline + '|' : ''}${guard}${atom})`,
    // Positive lengths consume one character or one logical separator.
    // Their alternatives are disjoint, so repeating one cannot backtrack
    // across different decompositions of the text.
    simpleLength(source: string, at: number) {
      for (const assertion of assertions) if (source.startsWith(assertion, at)) return -assertion.length;
      if (source.startsWith(newline, at)) return newline.length;
      guarded.lastIndex = at;
      return guarded.test(source) ? guarded.lastIndex - at : 0;
    },
  };
})();

(function () {
'use strict';
const L: LispApi = globalThis.L, Ed: EdApi = globalThis.Ed, E = Ed.E, H = Ed.hooks, EC = globalThis.EvilCore;
const { intern, NIL, signal, pr, arr, listOf, truthy, Sym } = L;
const bool = (b: unknown) => !!b, T = true;
const { D, CMD, put, stateOf, setState, textToKeys, firstNonBlank } = EC;
const { bol, eol, lineNo, lastLineStart, lineStartOf } = Ed;
const cur = () => E.current;
/* The flags \v and \c set as a pattern is converted. */
interface EvilReState { very: boolean; icase: boolean | null }
/* An entry of evil-ex-commands: the required part of the name ("w" of "w[rite]"), the whole name, the command. */
interface EvilExEntry { req: string; full: string; cmd: SchemeValue }

/* ---------- Vim regular expressions ---------- */
const POSIX: Record<string, string | undefined> = { alpha: '\\p{L}', digit: '0-9', alnum: '\\p{L}\\p{N}', space: '\\s', upper: '\\p{Lu}', lower: '\\p{Ll}', blank: ' \\t', punct: '\\p{P}', xdigit: '0-9A-Fa-f', word: '\\w' };
const { keyword, wordStart, wordEnd, lineStart, lineEnd, newline, lineAtom } = EdVimRegexAtoms;
const CLASSES: Record<string, string | undefined> = { s: '[ \\t]', S: '[^ \\t]', d: '[0-9]', D: '[^0-9]', w: '[0-9A-Za-z_]', W: '[^0-9A-Za-z_]', a: '[A-Za-z]', A: '[^A-Za-z]',
  l: '[a-z]', L: '[^a-z]', u: '[A-Z]', U: '[^A-Z]', x: '[0-9A-Fa-f]', X: '[^0-9A-Fa-f]', h: '[A-Za-z_]', H: '[^A-Za-z_]',
  k: keyword, i: keyword, o: '[0-7]', O: '[^0-7]', t: '[\\t]', e: '[\\x1b]', r: '[\\r]' };
const SYNTAX = /[\^$\\.*+?()[\]{}|\/]/;
function bracket(p: string, i: number, multiline = false): [string, number] | null {
  let out = '[', j = i + 1;
  const negated = p[j] === '^';
  if (negated) { out += '^'; j++; }
  if (p[j] === ']') { out += '\\]'; j++; }
  for (; j < p.length && p[j] !== ']'; j++) {
    if (p.startsWith('[:', j)) { const e = p.indexOf(':]', j); if (e > 0) { out += POSIX[p.slice(j + 2, e)] || ''; j = e + 1; continue; } }
    if (p[j] === '\\' && j + 1 < p.length) {
      const d = p[++j];
      if (d === 'n' && !negated) multiline = true;
      out += 'ntrdsw'.includes(d) || SYNTAX.test(d) || d === '-' ? '\\' + d : d;
      continue;
    }
    out += p[j] === '[' ? '\\[' : p[j];
  }
  if (j >= p.length) return null;
  return [lineAtom(out + ']', multiline), j + 1];
}
function specialAtom(code: string, multiline: boolean): string | undefined {
  if (code === '^') return lineStart;
  if (code === '$') return lineEnd;
  if (code === 'n') return newline;
  if (code === '.') return lineAtom('[\\s\\S]', multiline);
  const atom = CLASSES[code];
  if (atom) return multiline || code === 'r' || atom.startsWith('[^') ? lineAtom(atom, multiline) : atom;
}
function convert(p: string, st: EvilReState) {
  let out = '', i = 0;
  while (i < p.length) {
    const c = p[i];
    if (c === '\\') {
      const d = p[i + 1]; i += 2;
      if (d === undefined) { out += '\\\\'; break; }
      if (d === 'v') { st.very = true; continue; }
      if (d === 'm' || d === 'M' || d === 'V') { st.very = false; continue; }
      if (d === 'c') { st.icase = true; continue; }
      if (d === 'C') { st.icase = false; continue; }
      if (d === '_') {
        const code = p[i++];
        const r = code === '[' ? bracket(p, i - 1, true) : null;
        if (r) { out += r[0]; i = r[1]; }
        else {
          const atom = specialAtom(code, true);
          if (!atom) return signal('invalid-regexp', 'Invalid Vim multiline atom');
          out += atom;
        }
        continue;
      }
      if (d !== '^' && d !== '$' && d !== '.') {
        const atom = specialAtom(d, false);
        if (atom) { out += atom; continue; }
      }
      if (st.very) {
        out += /[0-9]/.test(d) || SYNTAX.test(d) ? '\\' + d : d;
        continue;
      }
      if (d === '(') { out += '('; continue; }
      if (d === ')') { out += ')'; continue; }
      if (d === '|') { out += '|'; continue; }
      if (d === '+') { out += '+'; continue; }
      if (d === '?' || d === '=') { out += '?'; continue; }
      if (d === '<' || d === '>') { out += d === '<' ? wordStart : wordEnd; continue; }
      if (d === '{') {
        let j = p.indexOf('}', i); if (j < 0) j = p.length;
        let body = p.slice(i, j).replace(/\\$/, ''); i = j + 1;
        const lazy = body.startsWith('-'); if (lazy) body = body.slice(1);
        const q = body === '' ? '*' : `{${body.startsWith(',') ? '0' + body : body}}`;
        out += q + (lazy ? '?' : ''); continue;
      }
      if (/[0-9]/.test(d)) { out += '\\' + d; continue; }
      out += SYNTAX.test(d) ? '\\' + d : d;
      continue;
    }
    if (c === '[') { const r = bracket(p, i); if (r) { out += r[0]; i = r[1]; continue; } out += '\\['; i++; continue; }
    if (c === '\n' || c === '\r' && p[i + 1] === '\n') { out += newline; i += c === '\r' ? 2 : 1; continue; }
    if (c === '\r') { out += specialAtom('r', false); i++; continue; }
    if (c === '^' || c === '$' || c === '.') { out += specialAtom(c, false); i++; continue; }
    if (st.very) {
      if (c === '<' || c === '>') { out += c === '<' ? wordStart : wordEnd; i++; continue; }
      if (c === '=') { out += '?'; i++; continue; }
      if (c === '/') { out += '\\/'; i++; continue; }
      out += c; i++; continue;
    }
    if ('()|+?{}/'.includes(c)) { out += '\\' + c; i++; continue; }
    out += c; i++;
  }
  return out;
}
const reCache = new Map<string, RegExp>();
function vimRegex(pat: string, mode = L.get('evil-ex-search-case'), condition = 'user-error') {
  const key = pat + '\u0000' + pr(mode);
  if (reCache.has(key)) return reCache.get(key)!;
  const st: EvilReState = { very: false, icase: null };
  let source;
  const zs = pat.indexOf('\\zs'), ze = pat.indexOf('\\ze');
  if (zs >= 0 || ze >= 0) {
    const a = zs >= 0 ? zs : 0, z = ze >= 0 ? ze : pat.length;
    const pre = zs >= 0 ? pat.slice(0, zs) : '', main = pat.slice(zs >= 0 ? a + 3 : 0, z), post = ze >= 0 ? pat.slice(z + 3) : '';
    source = (pre ? `(?<=${convert(pre, st)})` : '') + convert(main, st) + (post ? `(?=${convert(post, st)})` : '');
  } else source = convert(pat, st);
  let icase = st.icase;
  if (icase === null) {
    icase = mode === intern('insensitive') ? true : mode === intern('sensitive') ? false : !/[A-Z]/.test(pat.replace(/\\./g, ''));
  }
  let re!: RegExp;
  try { re = new RegExp(source, 'gu' + (icase ? 'i' : '')); }
  catch (e) { signal(condition, `E383: Invalid search string: ${pat}`); }
  if (reCache.size > 200) reCache.clear();
  reCache.set(key, re);
  return re;
}
Ed.vimSearchRegex = (source, casing) => vimRegex(source, intern(casing), 'invalid-regexp');
D('evil-regexp-to-js', 'PATTERN', 'The JavaScript source of the Vim regular expression PATTERN.', ([p]: SchemeValue[]) => vimRegex(p as string).source);

/* Shared with Ex addresses, global, and the search register. */
function rememberSearch(pattern: string, dir: number) {
  E.search = { pattern, dir };
  const history = Ed.historyFor('vim-search');
  if (history[0] !== pattern) { history.unshift(pattern); if (history.length > 100) history.pop(); }
}
D('evil-search-state', '[PATTERN DIRECTION]', 'Read the last Vim search as #(PATTERN DIRECTION), or record the supplied search.', ([pat, dir]: SchemeValue[]) => {
  if (!L.absent(pat)) {
    if (typeof pat !== 'string' || (dir !== 1 && dir !== -1)) return signal('wrong-type-argument', 'expected a Vim pattern and direction');
    rememberSearch(pat, Number(dir));
  }
  return [E.search.pattern ?? false, E.search.dir];
});

/* ---------- the : command line ---------- */
function exTable() {
  const out: EvilExEntry[] = [];
  for (const p of arr(L.get('evil-ex-commands') ?? NIL)) {
    const spec = L.car(p), cmd = L.cdr(p);
    if (typeof spec !== 'string') continue;
    const m = /^([^\[]*)(?:\[(.*)\])?$/.exec(spec);
    if (!m) continue;   // a name like "foo[bar" (no closing bracket) is no command
    out.push({ req: m[1], full: m[1] + (m[2] || ''), cmd });
  }
  return out;
}
function resolveEx(name: string) {
  const tab = exTable();
  return (tab.find(e => e.full === name) || tab.find(e => name.length >= e.req.length && e.full.startsWith(name)) || null);
}
function lastLine(t: EdText) { return lineNo(t, lastLineStart(t)); }
async function regexpAddress(b: EdBuffer, pat: string, from: number, dir: 1 | -1) {
  const validate = addressTarget(b);
  const t = b.rope, lo = b.restriction?.s ?? 0, hi = b.restriction?.e ?? t.length;
  const last = lineStartOf(t, lastAccessibleLine(b));
  const lastGap = Math.min(eol(t, last), hi);
  const pattern = L.call('search-compile', [pat, intern('vim'), L.get('evil-ex-search-case')]);
  const expires = performance.now() + 500;
  for (const start of [dir > 0 ? Math.max(lo, from) : Math.min(lastGap, from - 1), dir > 0 ? lo : lastGap]) {
    validate();
    if (start < lo || start > lastGap) continue;
    const iterator = L.call('search-open', [pattern, lo + 1, hi + 1, start + 1, dir]);
    try {
      for (;;) {
        const ms = expires - performance.now();
        if (ms <= 0) return signal('search-timeout', 'Search timed out');
        const [status, rows] = await Ed.callWithEditorIO(intern('search-next'), [iterator, 1, ms]) as [SchemeValue, EdSearchRow[]];
        if (rows.length) {
          const at = rows[0][0] - 1;
          if (at <= lastGap) return lineNo(t, at);
          break; // A forward hit at the phantom line after the final LF.
        }
        if (status === intern('done')) break;
        await Ed.yieldCommand();
      }
    } finally { L.call('search-close!', [iterator]); }
  }
  return signal('user-error', `E486: Pattern not found: ${pat}`);
}
type Address = { line: number; i: number } | null;
function parseAddress(b: EdBuffer, s: string, i: number, curLine: number): Address | Promise<Address> {
  const t = b.rope;
  let line: number | null = null;
  const c = s[i];
  if (/[0-9]/.test(c)) { let j = i; while (/[0-9]/.test(s[j])) j++; line = +s.slice(i, j); i = j; }
  else if (c === '.') { line = curLine; i++; }
  else if (c === '$') { line = lastAccessibleLine(b); i++; }
  else if (c === "'") {
    const mk = s[i + 1]; i += 2;
    const pos = b.marks[mk === "'" ? '`' : mk];
    if (pos === undefined) signal('user-error', 'E20: Mark not set');
    line = lineNo(t, Math.min(pos!, t.length));
  } else if (c === '/' || c === '?') {
    let j = i + 1, pat = '';
    while (j < s.length && s[j] !== c) { if (s[j] === '\\' && s[j + 1] === c) { pat += c; j += 2; continue; } pat += s[j++]; }
    i = j < s.length ? j + 1 : j;
    if (!pat) pat = E.search.pattern || '';
    const start = lineStartOf(t, curLine);
    return regexpAddress(b, pat, c === '/' ? eol(t, start) + 1 : start, c === '/' ? 1 : -1)
      .then(result => addressOffsets(s, i, result));
  } else if (c === '+' || c === '-') line = curLine;
  if (line === null) return null;
  return addressOffsets(s, i, line);
}
function addressOffsets(s: string, i: number, line: number): NonNullable<Address> {
  while (s[i] === '+' || s[i] === '-') {
    const sign = s[i] === '+' ? 1 : -1; i++;
    let j = i; while (/[0-9]/.test(s[j])) j++;
    line += sign * (j > i ? +s.slice(i, j) : 1); i = j;
  }
  return { line, i };
}
async function parseRange(b: EdBuffer, s: string): Promise<{ lines: [number, number] | null; i: number }> {
  const t = b.rope;
  let i = 0, curLine = lineNo(t, b.pt);
  while (s[i] === ' ' || s[i] === ':') i++;
  if (s[i] === '%') return { lines: [b.restriction ? lineNo(t, b.restriction.s) : 1, lastAccessibleLine(b)], i: i + 1 };
  const a = await parseAddress(b, s, i, curLine);
  if (!a) return { lines: null, i };
  i = a.i;
  if (s[i] === ',' || s[i] === ';') {
    if (s[i] === ';') curLine = a.line;
    const z = await parseAddress(b, s, i + 1, curLine);
    if (z) return { lines: [a.line, z.line], i: z.i };
    return { lines: [a.line, curLine], i: i + 1 };
  }
  return { lines: [a.line, a.line], i };
}
function lastAccessibleLine(b: EdBuffer) {
  const q = b.restriction;
  return q ? lineNo(b.rope, Math.max(q.s, q.e - 1)) : lastLine(b.rope);
}
function checkLines(b: EdBuffer, lines: [number, number]): [number, number] {
  let [l1, l2] = lines;
  if (l1 > l2) [l1, l2] = [l2, l1];
  const last = lastAccessibleLine(b);
  if (l1 < (b.restriction ? lineNo(b.rope, b.restriction.s) : 0) || l2 > last) signal('user-error', 'E16: Invalid range');
  return [Math.max(1, l1), Math.max(1, l2)];
}
function addressTarget(b: EdBuffer) {
  const generation = Ed.inputGeneration(), fence = Ed.captureFenceTarget(), version = b.ver, restriction = b.restriction, point = b.pt;
  return () => {
    if (cur() !== b || Ed.inputGeneration() !== generation || (fence ? !fence() : Ed.captureFenceTarget())) Ed.quietQuit();
    if (b.ver !== version || b.restriction !== restriction || b.pt !== point)
      signal('search-stale', 'Ex address target changed');
  };
}
async function exExecute(line: string) {
  const s = line.replace(/^[\s:]+/, '');
  if (!s) return;
  if (s[0] === '(') { await L.call('%eval-scheme-in-frame', [s]); return; }
  const b = cur();
  const validate = addressTarget(b);
  const r = await parseRange(b, s);
  validate();
  const command = s.slice(r.i).replace(/^\s+/, '');
  if (!command || command === '|') {
    const lines = r.lines && checkLines(b, r.lines);
    if (!lines) return;
    EC.pushJump(b, b.pt);
    b.pt = firstNonBlank(b.rope, lineStartOf(b.rope, lines[1] === 0 ? 1 : lines[1]));
    return;
  }
  /* :!COMMAND: all that follows the ! is the shell line, whatever its first character. */
  const m = /^(!|[a-zA-Z]+|&&|&|~|[<>=@*#]+)/.exec(command);
  if (!m) signal('user-error', `E492: Not an editor command: ${line}`);
  let name = m![1], rest = command.slice(name.length);
  let bang = false;
  if (/^[<>]+$/.test(name) && name.length > 1) { rest = name.slice(1) + rest; name = name[0]; }
  if (rest[0] === '!' && name !== '!') { bang = true; rest = rest.slice(1); }
  let arg = rest.replace(/^\s+/, '');
  const e = resolveEx(name);
  let lines = r.lines;
  if (lines) {
    const address = e && L.prop(e.cmd, 'evil-ex-address');
    // Tab commands read a leading decimal address as their argument, not as a buffer line.
    if (address === intern('tab')) {
      const number = s.slice(0, r.i);
      if (!/^\d+$/.test(number) || arg) signal('user-error', 'Expected a single tab number');
      arg = number;
      lines = null;
    } else if (address === intern('none')) signal('user-error', 'E481: No range allowed');
    else lines = checkLines(b, lines);
  }
  if (!e) signal('user-error', `E492: Not an editor command: ${line}`);
  const saved = E.ex;
  E.ex = { owner: b, lines: lines && lines[0] === 0 ? [1, Math.max(1, lines[1])] : lines, arg: arg || null, bang, name, line };
  try { await ((truthy(L.prop(e!.cmd, 'ex-project')) && Ed.runInlineCommand(e!.cmd)) || Ed.callInteractively(e!.cmd)); }
  finally { E.ex = saved; }
}
EC.exExecute = exExecute;
D('evil-ex-execute', 'STRING', 'Run STRING as an ex command line.', ([s]: SchemeValue[]) => exExecute(s as string).catch(err => { Ed.reportError(err); }));
D('evil-ex-name', '', 'The active Ex invocation name or #f.', () => E.ex?.name ?? false);
function exCompleter(text: string) {
  const m = /^(\s*(?:%|'<,'>|[.$\d,;+\-]*)\s*)([a-zA-Z]*)(!?)(\s+(.*))?$/.exec(text);
  if (!m) return [];
  const [, pre, name, bang, sp, arg] = m;
  if (sp === undefined) return [...new Set(exTable().map(e => e.full))].filter(n => /^[a-z]/i.test(n) && n.startsWith(name)).sort().map(n => pre + n);
  const e = resolveEx(name);
  if (!e) return [];
  const kind = L.prop(e.cmd, 'evil-ex-complete');
  let items: string[] = [];
  if (kind === intern('file')) items = Ed.Store.list().concat(E.buffers.filter(x => x.file).map(x => x.file!));
  else if (kind === intern('buffer')) items = Ed.bufferNames();
  else if (kind === intern('option')) items = arr(L.get('evil-ex-option-names') ?? NIL) as string[];
  else if (kind === intern('function')) items = Ed.functionNames();
  items = [...new Set(items)].sort();
  const a = arg || '';
  const words = a.split(' '), lastw = words.pop()!, head = words.length ? words.join(' ') + ' ' : '';
  return items.filter(x => x.startsWith(lastw)).map(x => `${pre}${name}${bang} ${head}${x}`);
}
const exLabel = (s: string) => (s.match(/(\S+)$/) || ['', ''])[1].replace(/^[%.$\d,;+\-'<>]+(?=[a-z])/i, '');
CMD('evil-ex', async () => {
  const b = cur(), st = stateOf(b);
  let init = '';
  if (st === 'visual') { EC.visualRange(b, true); init = "'<,'>"; }
  else if (E.prefixArg !== null) { const c = Ed.prefixNumeric(E.prefixArg); init = c === 1 ? '.' : `.,.+${c - 1}`; }
  return [await Ed.readMini(':', init, exCompleter, { history: E.exHistory, label: exLabel, match: c => c, kind: 'ex', keepOrder: true, noIndex: true })];
}, 'COMMAND', 'Read an ex command line and run it (:). A line that starts with ( is evaluated as Lisp.', async ([s]: [string]) => {
  if (!s.trim()) return false;
  E.lastEx = s;
  await exExecute(s);
  return false;
});
put('evil-ex', 'input-at-origin', intern('projection-dispatch'));
/* The ! operator, as in Vim and evil: the lines of the motion (or of the selection) give the ex line its range,
   .,.+N! (or '<,'>!), and the shell line typed after it filters them (:{range}!, src/compile.ts). */
CMD('evil-shell-command', async () => {
  if (!Ed.proc.available()) signal('process-error', 'No process here: ! runs commands in the desktop program (edwin, edwinclient)');
  const b = cur();
  let init = "'<,'>!";
  if (stateOf(b) === 'visual') EC.visualRange(b, true);
  else {
    const [s, e] = await EC.readRange(), t = b.rope, l1 = lineNo(t, s), l2 = lineNo(t, e > s ? e - 1 : e);
    b.pt = lineStartOf(t, l1);
    init = l2 > l1 ? `.,.+${l2 - l1}!` : '.!';
  }
  return [await Ed.readMini(':', init, exCompleter, { history: E.exHistory, label: exLabel, kind: 'ex', keepOrder: true, noIndex: true })];
}, 'COMMAND', 'Filter the lines of a motion or of the selection through a shell command (!): read the ex line .,.+N! (\'<,\'>! in Visual state) and run it.', async ([s]: [string]) => {
  if (!s.trim()) return false;
  E.lastEx = s;
  await exExecute(s);
  return false;
});
L.put(intern('evil-shell-command'), 'evil-operator', true);
L.put(intern('evil-shell-command'), 'evil-repeat', intern('abort'));

/* ---------- ex commands written in JavaScript ---------- */
function splitDelimited(arg: string, count: number) {
  const d = arg[0];
  if (!d || /[a-zA-Z0-9\\"| ]/.test(d)) signal('user-error', 'E146: Regular expressions can’t be delimited by letters');
  const parts: (string | null)[] = []; let i = 1, cur2 = '';
  while (parts.length < count && i <= arg.length) {
    if (i === arg.length || arg[i] === d) { parts.push(cur2); cur2 = ''; i++; if (i > arg.length) break; continue; }
    if (arg[i] === '\\' && i + 1 < arg.length) { cur2 += arg[i + 1] === d ? d : arg[i] + arg[i + 1]; i += 2; continue; }
    cur2 += arg[i++];
  }
  while (parts.length < count) parts.push(null);
  return { parts, rest: arg.slice(Math.min(i, arg.length)) };
}
D('evil-ex-delimited-arguments', 'INPUT COUNT', 'Parse COUNT delimited Ex fields, then return them and the remaining suffix in a vector.', ([arg, count]: SchemeValue[]) => {
  if (typeof arg !== 'string' || typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 16)
    return signal('wrong-type-argument', 'expected Ex input and a field count from 1 to 16');
  const { parts, rest } = splitDelimited(arg, count);
  return [...parts.map(part => part ?? false), rest];
});
function expandReplacement(rep: string, m: (string | false)[], max: number) {
  let out = '', mode: string | null = null, once: string | null = null;
  const add = (s: string) => {
    if (out.length + s.length > max) return replacementTooLarge();
    for (const ch of s) {
      let c = ch;
      if (once) { c = once === 'u' ? c.toUpperCase() : c.toLowerCase(); once = null; }
      else if (mode) c = mode === 'U' ? c.toUpperCase() : c.toLowerCase();
      out += c;
    }
    if (out.length > max) return replacementTooLarge();
  };
  for (let i = 0; i < rep.length; i++) {
    const c = rep[i];
    if (c === '\\' && i + 1 < rep.length) {
      const d = rep[++i];
      if (/[0-9]/.test(d)) add(m[+d] || '');
      else if (d === 'n' || d === 'r') add('\n');
      else if (d === 't') add('\t');
      else if (d === 'u' || d === 'l') once = d;
      else if (d === 'U' || d === 'L') mode = d;
      else if (d === 'e' || d === 'E') mode = null;
      else add(d);
    } else if (c === '&') add(m[0] || '');
    else add(c);
  }
  return out;
}
/* REP compiled to a function of the match: a constant when it has no escapes or &, a join of
   pieces when it has no case changes, else expandReplacement. */
const replacementTooLarge = () => signal('user-error', 'Replacement plan is too large; use a smaller range') as never;
/* Resolve ~ before saving the previous template: later repeats must keep the
   original meaning, including capture references and escaped literal tildes. */
D('vim-prepare-replacement', 'TEMPLATE [PREVIOUS]', 'Resolve previous-replacement references and identify the captures used by TEMPLATE.', ([value, previous]: SchemeValue[]) => {
  if (typeof value !== 'string') return signal('wrong-type-argument', 'expected a Vim replacement template', value);
  const template = value;
  if (template.length > 16384) return signal('user-error', 'Replacement template is too large');
  if (!/[\\~]/.test(template)) return [template, 1];
  const old = Array.isArray(previous) ? previous as [string, number] : null;
  let out = '', captures = 1; // capture 0 is also needed to detect a no-op
  for (let i = 0; i < template.length; i++) {
    const c = template[i];
    if (c === '\\') {
      const next = template[++i] ?? '\\'; // a trailing literal slash stays literal when embedded
      if (next >= '0' && next <= '9') captures |= 1 << +next;
      out += c + next;
    } else if (c === '~') {
      if (old) { out += old[0]; captures |= old[1]; }
    } else out += c;
    if (out.length > 16384) return signal('user-error', 'Replacement template is too large');
  }
  return [out, captures];
});

D('vim-retain-replacement-captures', 'MATCH MASK', 'Keep only the MATCH captures needed to render a Vim replacement.', ([match, mask]: SchemeValue[]) => {
  const [beg, end, captures] = match as EdSearchRow;
  const indices = mask as number;
  if (captures.length < 11 && (indices & ((1 << captures.length) - 1)) === (1 << captures.length) - 1) return match;
  const retained = [captures[0]];
  for (let i = 1; i < 10 && i < captures.length; i++) {
    if (indices & (1 << i)) {
      while (retained.length < i) retained.push(false);
      retained.push(captures[i]);
    }
  }
  return [beg, end, retained];
});
function compileRep(rep: string): (m: (string | false)[], max: number) => string {
  if (!/[\\&]/.test(rep)) return () => rep;
  if (/\\[uUlLeE]/.test(rep)) return (m, max) => expandReplacement(rep, m, max);
  const parts: (string | number)[] = [];
  let lit = '';
  for (let i = 0; i < rep.length; i++) {
    const c = rep[i];
    if (c === '\\' && i + 1 < rep.length) {
      const d = rep[++i];
      if (/[0-9]/.test(d)) { parts.push(lit, +d); lit = ''; }
      else lit += d === 'n' || d === 'r' ? '\n' : d === 't' ? '\t' : d;
    } else if (c === '&') { parts.push(lit, 0); lit = ''; }
    else lit += c;
  }
  parts.push(lit);
  return (m, max) => {
    let out = '';
    for (const part of parts) {
      const piece = typeof part === 'number' ? m[part] || '' : part;
      if (out.length + piece.length > max) replacementTooLarge();
      out += piece;
    }
    return out;
  };
}
D('vim-expand-replacements', 'TEMPLATE CAPTURES', 'Expand a Vim replacement template against each vector of captures.', ([template, captures]: SchemeValue[]) => {
  if (typeof template !== 'string' || !Array.isArray(captures)) return signal('wrong-type-argument', 'expected a replacement template and capture vectors');
  if (template.length > 16384) return signal('user-error', 'Replacement template is too large');
  const expand = compileRep(template);
  let units = 0;
  return captures.map(row => {
    if (!Array.isArray(row) || !row.every(c => c === false || typeof c === 'string'))
      return signal('wrong-type-argument', 'expected capture strings or #f');
    const text = expand(row as (string | false)[], (2 << 20) - units);
    units += text.length;
    if (units > 2 << 20) replacementTooLarge();
    return text;
  });
});
async function globalCmd(invert: boolean) {
  const b = cur(), t = b.rope, arg = E.ex && E.ex.arg ? E.ex.arg : '';
  const inv = invert || (E.ex && E.ex.bang);
  const { parts, rest } = splitDelimited(arg, 1);
  const pattern = parts[0] || E.search.pattern;
  if (!pattern) signal('user-error', 'E35: No previous regular expression');
  const re = vimRegex(pattern!), test = new RegExp(re.source, re.flags.replace('g', ''));
  rememberSearch(pattern!, 1);
  const [l1, l2] = E.ex && E.ex.lines ? E.ex.lines : [1, lastLine(t)];
  const marks: EdTempMarker[] = [];
  let ls = lineStartOf(t, l1);
  for (let l = l1; l <= l2; l++) {
    const le = eol(t, ls);
    const end = le < t.length && t.charCodeAt(le - 1) === 13 ? le - 1 : le;
    if (test.test(t.slice(ls, end)) !== inv) { const m = { pos: ls }; b.temps.add(m); marks.push(m); }
    if (le >= t.length) break;
    ls = le + 1;
  }
  if (!marks.length) { signal('user-error', `E486: Pattern not found: ${pattern}`); }
  const cmd = rest.trim() || 'p';
  const before = lineNo(b.rope, b.rope.length);
  E.printed = [];
  try {
    for (const m of marks) {
      if (m.dead) continue;
      b.pt = m.pos;
      await exExecute(cmd);
    }
  } finally { for (const m of marks) b.temps.delete(m); }
  const after = lineNo(b.rope, b.rope.length);
  if ((E.printed as string[]).length) { Ed.message((E.printed as string[]).join('\n')); }
  else if (before - after > 2) Ed.message(`${before - after} fewer lines`);
  E.printed = null;
  return false;
}
CMD('evil-ex-global', '', '', 'Run an ex command on every line that matches: :g/PATTERN/COMMAND. :g! runs it on lines that do not match.', () => globalCmd(false));
CMD('evil-ex-vglobal', '', '', 'Run an ex command on every line that does not match: :v/PATTERN/COMMAND.', () => globalCmd(true));
CMD('evil-ex-print', '<L>', 'BEG END', 'Show the lines in the echo area (:p).', ([s, e]: [number, number]) => {
  const b = cur(), text = b.rope.slice(s - 1, e - 1).replace(/\n$/, '');
  if (E.printed) (E.printed as string[]).push(text); else Ed.message(text);
  return false;
});
CMD('evil-ex-normal', '', '', 'Type the keys of the argument in Normal state, once on each line of the range (:normal).', async () => {
  const b = cur(), arg = E.ex && E.ex.arg ? E.ex.arg : '';
  if (!arg) signal('user-error', 'E471: Argument required');
  const keys = textToKeys(arg);
  const lines = E.ex && E.ex.lines;
  const finish = () => {
    const w = cur(), st = stateOf(w);
    if (st === 'insert' || st === 'replace') { EC.setState(w, 'normal'); E.ins = null; if (w.pt > bol(w.text, w.pt)) w.pt--; }
    else if (st === 'visual' || st === 'operator') EC.setState(w, 'normal');
  };
  const wasSup = E.suppressUndo; E.suppressUndo = true;
  const savedEx = E.ex; E.ex = null;
  try {
    if (!lines) { await Ed.executeKeys(keys); finish(); return false; }
    const t = b.rope, marks: EdTempMarker[] = [];
    let ls = lineStartOf(t, lines[0]);
    for (let l = lines[0]; l <= lines[1]; l++) { const m = { pos: ls }; b.temps.add(m); marks.push(m); const le = eol(t, ls); if (le >= t.length) break; ls = le + 1; }
    try {
      for (const m of marks) { if (m.dead) continue; b.pt = m.pos; await Ed.executeKeys(keys); finish(); }
    } finally { for (const m of marks) b.temps.delete(m); }
  } finally { E.suppressUndo = wasSup; E.ex = savedEx; }
  return false;
});
const destination = D('evil-ex-address-line', 'ADDRESS', 'Resolve an Ex line address from the current point, or return #f if there is no address.', ([arg]: SchemeValue[]) => {
  if (typeof arg !== 'string') return false;
  const b = cur(), text = arg.trim();
  if (/^[/?]/.test(text)) return signal('cannot-block', 'Regexp addresses need a suspending caller');
  return (parseAddress(b, text, 0, lineNo(b.rope, b.pt)) as Address)?.line ?? false;
}) as SchemeProcedure;
destination.gen = function* ([arg]) {
  if (typeof arg !== 'string' || !/^[/?]/.test(arg.trim())) return destination([arg]) as SchemeValue;
  if (!L.S.canSuspendHere()) return signal('cannot-block', 'Regexp addresses need a suspending caller');
  const b = cur(), validate = addressTarget(b);
  const address = (yield new L.S.Block(parseAddress(b, arg.trim(), 0, lineNo(b.rope, b.pt)) as Promise<Address>, 'Ex destination')) as Address;
  validate();
  return address?.line ?? false;
};
for (const n of ['evil-ex', 'evil-ex-global', 'evil-ex-vglobal', 'evil-ex-normal'])
  put(n, 'evil-repeat', intern('abort'));

/* ---------- files and buffers for the ex commands ---------- */
D('insert-file-contents', 'FILENAME', 'Insert the saved file FILENAME at point. Return its length.', ([f]: SchemeValue[]) => {
  if (H.remoteFiles?.isPath(String(f))) return H.remoteFiles.insertFile(cur(), String(f));
  const v = Ed.Store.get(String(f)); if (v === null) signal('user-error', `E484: Can’t open file ${f}`);
  const b = cur(), p = b.pt; Ed.insertText(b, v!); b.pt = p; return v!.length;
});
{
  const load = L.toFn(intern('load'));
  D('load', 'FILE [env]', 'Evaluate the file FILE: the buffer visiting it, a saved file, or a file the host can read.', ([f, env]: SchemeValue[]) => {
    load([String(f), env]);
    Ed.message(`Loaded ${f}`); return T;
  });
}

/* ---------- what the mode line and echo area show ---------- */
const NAMES = { normal: 'NORMAL', insert: 'INSERT', replace: 'REPLACE', operator: 'O-PENDING', motion: 'MOTION', emacs: 'EMACS' };
const VNAMES = { char: 'VISUAL', line: 'V-LINE', block: 'V-BLOCK' };
const escH = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as Record<string, string>)[c]);
function prefixBindings(seq: string) {
  const parts = seq.split(' '), seen = new Map<string, EdBinding>();
  for (const m of Ed.activeMaps(E.current)) {
    const km = Ed.lookupIn(m, parts);
    if (!(km instanceof Ed.Keymap)) continue;
    for (let k: EdKeymap | null = km; k; k = k.parent) for (const [key, d] of k.map) if (!seen.has(key) && d !== false) seen.set(key, d);
  }
  return [...seen].sort((a, b) => a[0].localeCompare(b[0]));
}
H.look = b => {
  const st = stateOf(b), o: EdLook = {};
  if (st) { o.state = st; o.tag = st === 'visual' ? VNAMES[b.visual!] || 'VISUAL' : NAMES[st]; }
  o.cursor = st === 'insert' ? 'bar' : st === 'replace' ? 'hbar' : st === 'operator' ? 'half' : st === null && !E.evil ? 'bar' : '';
  o.onChar = !!st && st !== 'insert' && st !== 'emacs';
  o.extra = E.macro ? `recording @${E.macro.reg}` : '';
  o.stateEcho = st === 'insert' ? (E.oneShot ? '-- (insert) --' : '-- INSERT --') : st === 'replace' ? '-- REPLACE --' : st === 'visual' ? `-- ${({ char: 'VISUAL', line: 'VISUAL LINE', block: 'VISUAL BLOCK' })[b.visual!] || 'VISUAL'} --` : '';
  if (E.macro && o.stateEcho) o.stateEcho += 'recording @' + E.macro.reg;
  const pend = E.pendingKeys ? E.pendingKeys.split(' ').map(k => k.length > 1 ? `<${k}>` : k).join('') : '';
  o.showcmd = E.countStr + (E.register ? '"' + E.register : '') + E.opShow + pend;
  if (E.pendingKeys && !E.mini && !/^ESC$/.test(E.pendingKeys)) {
    const items = prefixBindings(E.pendingKeys);
    if (items.length) {
      /* As data for a frame with no page (display.ts), and as the echo area's html. */
      o.prefixItems = items.slice(0, 48).map(([k, d]) => [k, d instanceof Ed.Keymap ? '+prefix' : L.cmdName(d as SchemeValue)]);
      o.prefixHelp = (o.prefixItems as [string, string][]).map(([k, d]) => `<span class="wk"><kbd>${escH(k)}</kbd>${escH(d)}</span>`).join('');
    }
  }
  return o;
};

/* ---------- keymaps and startup ---------- */
H.setup = () => {
  for (const s of ['normal', 'insert', 'visual', 'replace', 'operator', 'motion', 'emacs']) L.set(`evil-${s}-state-map`, new Ed.Keymap(`evil-${s}-state-map`));
  L.set('evil-inner-text-objects-map', new Ed.Keymap('evil-inner-text-objects-map'));
  L.set('evil-outer-text-objects-map', new Ed.Keymap('evil-outer-text-objects-map'));
  L.defvar('evil-ex-commands', NIL, 'Alist of ex command names ("w[rite]") to commands.');
  L.set('minibuffer-mode-map', L.get('scheme-mode-map'));
};
H.mouseDown = (b, p) => {
  const st = stateOf(b);
  if (st === 'visual') setState(b, 'normal');
  b.pt = p; b.markActive = false;
  if (st === 'normal' || st === 'motion' || st === 'visual') EC.clampNormal(b);
};
H.mouseDrag = (b, from, p) => {
  const st = stateOf(b);
  if (st === 'normal' || st === 'motion' || st === 'visual') {
    if (st !== 'visual') { b.mark = from; b.visual = 'char'; b.markActive = true; setState(b, 'visual'); }
    b.pt = Math.min(p, Math.max(0, b.rope.length - 1));
  } else { b.mark = from; b.pt = p; b.markActive = p !== from; }
};
globalThis.EvilEx = { vimRegex, exExecute, parseRange, resolveEx };
})();
