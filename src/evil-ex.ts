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
  // One character class, by itself or with the case of the text.
  const charClass = String.raw`\[(?:\\[\s\S]|[^\]\\])*\]`, exact = String.raw`\(\?-i:${charClass}\)`;
  const guarded = new RegExp(`${exact}|${escape('(?:')}(?:${escape(newline + '|')})?${escape(guard)}(?:${charClass}|${exact})\\)`, 'y');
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
const { bol, eol, lineNo, lineStartOf } = Ed;
const cur = () => E.current;
/* How a pattern is read: the last of \v \m \M \V, whether it ignores case, which of \c and \C it holds (\c
   counts when it holds both), and what stands before the place reached: a * after "start" or "caret" is a
   plain star, and only after "start" or "newline" is ^ the start of a line. */
interface EvilReState { magic: 'v' | 'm' | 'M' | 'V'; icase: boolean; flag: '' | 'c' | 'C'; before: 'start' | 'newline' | 'caret' | 'atom' }
/* An entry of evil-ex-commands: the required part of the name ("w" of "w[rite]"), the whole name, the command. */
interface EvilExEntry { req: string; full: string; cmd: SchemeValue }

/* ---------- Vim regular expressions ---------- */
const POSIX: Record<string, string | undefined> = { alpha: '\\p{L}', digit: '0-9', alnum: '\\p{L}\\p{N}', space: '\\s', upper: '\\p{Lu}', lower: '\\p{Ll}', blank: ' \\t', punct: '\\p{P}', xdigit: '0-9A-Fa-f', word: '\\w' };
const { keyword, wordStart, wordEnd, lineStart, lineEnd, newline, lineAtom } = EdVimRegexAtoms;
const CLASSES: Record<string, string | undefined> = { s: '[ \\t]', S: '[^ \\t]', d: '[0-9]', D: '[^0-9]', w: '[0-9A-Za-z_]', W: '[^0-9A-Za-z_]', a: '[A-Za-z]', A: '[^A-Za-z]',
  l: '[a-z]', L: '[^a-z]', u: '[A-Z]', U: '[^A-Z]', x: '[0-9A-Fa-f]', X: '[^0-9A-Fa-f]', h: '[A-Za-z_]', H: '[^A-Za-z_]',
  k: keyword, i: keyword, o: '[0-7]', O: '[^0-7]', t: '[\\t]', e: '[\\x1b]', r: '[\\r]' };
const SYNTAX = /[\^$\\.*+?()[\]{}|\/]/;
function bracket(p: string, i: number, icase: boolean, multiline = false): [string, number] | null {
  let out = '[', j = i + 1, cased = false;
  const negated = p[j] === '^';
  if (negated) { out += '^'; j++; }
  if (p[j] === ']') { out += '\\]'; j++; }
  for (; j < p.length && p[j] !== ']'; j++) {
    if (p.startsWith('[:', j)) { const e = p.indexOf(':]', j); if (e > 0) { const name = p.slice(j + 2, e); out += POSIX[name] || ''; cased ||= name === 'upper' || name === 'lower'; j = e + 1; continue; } }
    if (p[j] === '\\' && j + 1 < p.length) {
      const d = p[++j];
      if (d === 'n' && !negated) multiline = true;
      out += 'ntrdsw'.includes(d) || SYNTAX.test(d) || d === '-' ? '\\' + d : d;
      continue;
    }
    out += p[j] === '[' ? '\\[' : p[j];
  }
  if (j >= p.length) return null;
  return [lineAtom(cased && icase ? `(?-i:${out}])` : out + ']', multiline), j + 1];
}
function specialAtom(code: string, icase: boolean, multiline: boolean): string | undefined {
  if (code === '^') return lineStart;
  if (code === '$') return lineEnd;
  if (code === 'n') return newline;
  if (code === '.') return lineAtom('[\\s\\S]', multiline);
  const atom = CLASSES[code];
  if (!atom) return undefined;
  // Vim's \l \u \L \U look at the case of the text even when the search ignores it.
  const exact = icase && 'luLU'.includes(code) ? `(?-i:${atom})` : atom;
  return multiline || code === 'r' || atom.startsWith('[^') ? lineAtom(exact, multiline) : exact;
}
function convert(p: string, st: EvilReState) {
  let out = '', i = 0;
  const interval = () => {
    let j = p.indexOf('}', i); if (j < 0) j = p.length;
    let body = p.slice(i, j).replace(/\\$/, ''); i = j + 1;
    const lazy = body.startsWith('-'); if (lazy) body = body.slice(1);
    return (body === '' ? '*' : `{${body.startsWith(',') ? '0' + body : body}}`) + (lazy ? '?' : '');
  };
  while (i < p.length) {
    let c = p[i];
    const before = st.before;
    st.before = 'atom';
    if (st.magic === 'M' || st.magic === 'V') {
      // Here . * [ (and ^ $ after \V) are special with a backslash and plain without one.
      const swapped = st.magic === 'V' ? '.*[^$' : '.*[';
      if (swapped.includes(c)) { out += '\\' + c; i++; continue; }
      if (c === '\\' && i + 1 < p.length && swapped.includes(p[i + 1])) c = p[++i];
    }
    if (c === '\\') {
      const d = p[i + 1]; i += 2;
      if (d === undefined) { out += '\\\\'; break; }
      if (d === 'v' || d === 'm' || d === 'M' || d === 'V') { st.magic = d; st.before = before; continue; }
      if (d === 'c' || d === 'C') { if (st.flag !== 'c') st.flag = d; st.before = before; continue; }
      if (d === '_') {
        const code = p[i++];
        const r = code === '[' ? bracket(p, i - 1, st.icase, true) : null;
        if (r) { out += r[0]; i = r[1]; }
        else {
          const atom = specialAtom(code, st.icase, true);
          if (!atom) return signal('invalid-regexp', 'Invalid Vim multiline atom');
          out += atom;
        }
        continue;
      }
      if (d !== '^' && d !== '$' && d !== '.') {
        const atom = specialAtom(d, st.icase, false);
        if (atom) { out += atom; if (d === 'n') st.before = 'newline'; continue; }
      }
      if (st.magic === 'v') {
        out += /[0-9]/.test(d) || SYNTAX.test(d) ? '\\' + d : d;
        continue;
      }
      if (d === '(' || d === '|') { out += d; st.before = 'start'; continue; }
      if (d === ')') { out += ')'; continue; }
      if (d === '+') { out += '+'; continue; }
      if (d === '?' || d === '=') { out += '?'; continue; }
      if (d === '<' || d === '>') { out += d === '<' ? wordStart : wordEnd; continue; }
      if (d === '{') { out += interval(); continue; }
      if (/[0-9]/.test(d)) { out += '\\' + d; continue; }
      out += SYNTAX.test(d) ? '\\' + d : d;
      continue;
    }
    if (c === '[') { const r = bracket(p, i, st.icase); if (r) { out += r[0]; i = r[1]; continue; } out += '\\['; i++; continue; }
    if (c === '\n' || c === '\r' && p[i + 1] === '\n') { out += newline; i += c === '\r' ? 2 : 1; continue; }
    if (c === '\r') { out += specialAtom('r', false, false); i++; continue; }
    i++;
    if (c === '^' && (before === 'start' || before === 'newline' || st.magic === 'v' || st.magic === 'V')) { out += lineStart; st.before = 'caret'; continue; }
    // A $ inside a pattern is a plain dollar: only one at the end, or before \| \& \) or \n, is the end of the line.
    if (c === '$' && (st.magic === 'v' || st.magic === 'V' || /^(\\[cCmMvV])*($|\\[|&)n])/.test(p.slice(i)))) { out += lineEnd; continue; }
    if (c === '.') { out += specialAtom('.', false, false); continue; }
    if (c === '^' || c === '$' || c === '*' && (before === 'start' || before === 'caret')) { out += '\\' + c; continue; }
    if (st.magic === 'v') {
      if (c === '<' || c === '>') out += c === '<' ? wordStart : wordEnd;
      else if (c === '=') out += '?';
      else if (c === '{') out += interval();
      else if ('/}]'.includes(c)) out += '\\' + c;
      else { out += c; if (c === '(' || c === '|') st.before = 'start'; }
      continue;
    }
    out += '()|+?{}/]'.includes(c) ? '\\' + c : c;
  }
  return out;
}
function convertWhole(pat: string, icase: boolean): [string, EvilReState['flag']] {
  const st: EvilReState = { magic: 'm', icase, flag: '', before: 'start' };
  let source;
  const zs = pat.indexOf('\\zs'), ze = pat.indexOf('\\ze');
  if (zs >= 0 || ze >= 0) {
    const a = zs >= 0 ? zs : 0, z = ze >= 0 ? ze : pat.length;
    const pre = zs >= 0 ? pat.slice(0, zs) : '', main = pat.slice(zs >= 0 ? a + 3 : 0, z), post = ze >= 0 ? pat.slice(z + 3) : '';
    source = (pre ? `(?<=${convert(pre, st)})` : '') + convert(main, st) + (post ? `(?=${convert(post, st)})` : '');
  } else source = convert(pat, st);
  return [source, st.flag];
}
const reCache = new Map<string, RegExp>();
function vimRegex(pat: string, mode = L.get('evil-ex-search-case'), condition = 'user-error') {
  const key = pat + '\u0000' + pr(mode);
  if (reCache.has(key)) return reCache.get(key)!;
  let icase = mode === intern('insensitive') || mode !== intern('sensitive') && !/[A-Z]/.test(pat.replace(/\\(?:[_%][\s\S]|[\s\S])/g, ''));
  let [source, flag] = convertWhole(pat, icase);
  if (flag && icase !== (flag === 'c')) { icase = !icase; [source] = convertWhole(pat, icase); }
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
function rememberSearch(text: string, dir: number, offset: string) {
  // As one types it after / or in :s, also from the "/ register; the history has it as typed after this search's own / or ?.
  const quoted = (mark: string) => text.replace(/\\[\s\S]|[/?]/g, m => m === mark ? `\\${m}` : m);
  const pattern = quoted('/'), mark = dir < 0 ? '?' : '/', typed = quoted(mark) + (offset && mark + offset);
  E.search = { pattern, dir, offset };
  const history = Ed.historyFor('vim-search');
  if (history[0] !== typed) { history.unshift(typed); if (history.length > 100) history.pop(); }
}
D('evil-search-state', '[PATTERN DIRECTION [OFFSET]]', 'Read the last Vim search as #(PATTERN DIRECTION OFFSET), or record the supplied search. OFFSET is a string such as e+1, empty for none.', ([pat, dir, offset]: SchemeValue[]) => {
  if (!L.absent(pat)) {
    if (typeof pat !== 'string' || (dir !== 1 && dir !== -1)) return signal('wrong-type-argument', 'expected a Vim pattern and direction');
    rememberSearch(pat, Number(dir), L.absent(offset) ? '' : L.S.str(offset));
  }
  return [E.search.pattern ?? false, E.search.dir, E.search.offset ?? ''];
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
/* Whether CMD does anything with the lines before its name: it asks for them, or for the region that '<,'> comes from,
   in its interactive form, or says so with evil-ex-address lines. */
function takesLines(cmd: SchemeValue) {
  const spec = L.toFn(cmd).interactive;
  const form = typeof spec === 'function' ? pr((spec as SchemeProcedure).src).replace(/^\(lambda \(\) (.*)\)$/s, '$1') : String(spec);
  return L.prop(cmd, 'evil-ex-address') === intern('lines') || /<(?:[LRr%]|%\?)>|(?:^|\n)\*?r(?:$|\n)|region-(?:beginning|end)/.test(form);
}
// :!COMMAND takes its entire tail as the shell line; :kx is :k x.
const commandName = /^(!|k(?=[a-zA-Z]\s*$)|[a-zA-Z]+|&&|&|~|[<>=@*#]+)/;
async function exExecute(line: string, discard?: EdKeyboardDiscard) {
  const s = line.replace(/^[\s:]+/, '');
  if (!s) return;
  if (s[0] === '(') {
    if (Ed.inBufferEditPlan()) signal('user-error', 'Evaluation is not available in a checked buffer replay');
    await L.call('%eval-scheme-in-frame', [s]); return;
  }
  const b = cur();
  // Named commands cannot start with a line address. In particular, replaying
  // the same named command over many lines does not enter the address reader.
  const c = s.charCodeAt(0), named = c >= 65 && c <= 90 || c >= 97 && c <= 122;
  let range: [number, number] | false = false, i = 0;
  if (!named) {
    const pin = Ed.captureBufferEditTarget(), point = b.pt;
    [range, i] = await Ed.callWithEditorIO(intern('ex-parse-range'), [s]) as [false | [number, number], number];
    pin.validate();
    if (b.pt !== point) signal('search-stale', 'Ex address target changed');
  }
  const checked = (rows: [number, number]) => L.call('ex-check-lines', [rows]) as [number, number];
  const command = s.slice(i).replace(/^\s+/, '');
  if (!command || command === '|') {
    if (!range) return;
    // A line after the last one is the last one, for a command that only goes there.
    const last = Ed.lineNo(b.rope, Math.max(Ed.clampPoint(b, 0), Ed.clampPoint(b, b.rope.length) - 1)), [, end] = checked([Math.min(range[0], last), Math.min(range[1], last)]);
    L.call('evil-set-jump', [b.pt + 1]);
    b.pt = Ed.clampPoint(b, firstNonBlank(b.rope, lineStartOf(b.rope, end)));
    return;
  }
  const m = commandName.exec(command);
  if (!m) signal('user-error', `E492: Not an editor command: ${line}`);
  let name = m![1], rest = command.slice(name.length);
  let bang = false, shifts: number | null = null;
  if (/^(<+|>+)$/.test(name)) { shifts = name.length; name = name[0]; }
  if (rest[0] === '!' && name !== '!') { bang = true; rest = rest.slice(1); }
  let arg = rest.replace(/^\s+/, '');
  const e = resolveEx(name);
  // :r!COMMAND is :r !COMMAND.
  if (bang && L.prop(e?.cmd, 'evil-ex-shell-bang')) { bang = false; arg = '!' + arg; }
  let lines = range || null;
  if (lines) {
    const address = e && L.prop(e.cmd, 'evil-ex-address');
    // Tab commands read a leading decimal address as their argument, not as a buffer line.
    if (address === intern('tab')) {
      const number = s.slice(0, i);
      if (!/^\d+$/.test(number) || arg) signal('user-error', 'Expected a single tab number');
      arg = number;
      lines = null;
    } else if (e && !takesLines(e.cmd)) signal('user-error', 'E481: No range allowed');
    else {
      // Above the first line, where the command can put text there.
      if (lines[1] === 0 && L.prop(e?.cmd, 'evil-ex-line-0')) bang = true;
      lines = checked(lines);
    }
  }
  if (!e) signal('user-error', `E492: Not an editor command: ${line}`);
  Ed.requireLocalReplay(e!.cmd);
  // :d 3 and :2,4y a 3 take that many lines from the last line of the range.
  const counted = L.prop(e!.cmd, 'evil-ex-count') && /^([a-zA-Z"\-_+*]?)\s*(\d+)\s*$/.exec(arg);
  if (counted) {
    if (!+counted[2]) signal('user-error', 'E939: Positive count required');
    const from = lines ? lines[1] : Ed.lineNo(b.rope, b.pt);
    lines = [from, Math.max(from, Math.min(from + Number(counted[2]) - 1, Ed.lineNo(b.rope, Ed.lastLineStart(b.rope))))];
    arg = counted[1];
  }
  if (discard && !range && s === line) {
    if (e!.full === 'quit' && e!.cmd === intern('evil-quit') && bang && !arg) {
      await discard(); return;
    }
    if ((e!.full === 'qall' || e!.full === 'quitall') && e!.cmd === intern('evil-quit-all') && bang && !arg) {
      await discard(0); return;
    }
    if (e!.full === 'cquit' && e!.cmd === intern('evil-quit-all-with-error-code')) {
      const code = arg && L.call('string->number', [arg]);
      if (code && typeof code !== 'number') signal('wrong-type-argument', 'Expected a numeric exit status');
      await discard(typeof code === 'number' ? code & 255 : 1); return;
    }
  }
  const saved = E.ex, prefix = E.prefixArg;
  if (shifts) E.prefixArg = shifts;
  E.ex = { owner: b, lines: lines && lines[0] === 0 ? [1, Math.max(1, lines[1])] : lines, arg: arg || null, bang, name, line };
  try { await ((truthy(L.prop(e!.cmd, 'ex-project')) && Ed.runInlineCommand(e!.cmd)) || Ed.callInteractively(e!.cmd)); }
  finally { E.ex = saved; E.prefixArg = prefix; }
}
EC.exExecute = exExecute;
const runEx = D('evil-ex-execute', 'STRING', 'Run STRING as an ex command line.', ([s]: SchemeValue[]) =>
  exExecute(s as string).catch(err => { Ed.reportError(err); })) as SchemeProcedure;
runEx.gen = function* ([s]) {
  if (!L.S.canSuspendHere()) return signal('cannot-block', 'Ex replay needs a suspending caller');
  yield new L.S.Block(exExecute(s as string), 'Ex replay');
  return false;
};
D('evil-ex-command', 'NAME [INVOCATION?]', 'Look up Ex NAME. With INVOCATION?, read the name from a command tail following its address.', ([command, invocation]: SchemeValue[]) => {
  const name = typeof command === 'string' && (L.absent(invocation) ? command : commandName.exec(command)?.[1]);
  return name ? resolveEx(name)?.cmd ?? false : false;
});
D('evil-ex-name', '', 'The active Ex invocation name or #f.', () => E.ex?.name ?? false);
D('evil-ex-argument', '', 'Argument of the active Ex invocation or #f.', () => E.ex?.arg ?? false);
D('evil-ex-bang?', '', 'Does the active Ex invocation have a bang?', () => !!E.ex?.bang);
CMD('evil-ex-print-directory', '', '', 'Show the directory relative file names start from (:pwd).', () => {
  Ed.message(Ed.host.files?.cwd ?? signal('user-error', 'No working directory here'));
});
/* As Vim's path of "." and "": beside this file, then in the working directory. A dot or comma that ends a
   sentence is not in the name when no such file exists. */
CMD('evil-find-file-at-point', '', '', 'Visit the file whose name is at point or next on this line (gf).', async () => {
  const b = cur(), start = bol(b.rope, b.pt), line = b.rope.slice(start, eol(b.rope, b.pt));
  const name = [...line.matchAll(/[\p{L}\p{N}/.\-_+,#$%~=@]+/gu)].find(m => start + m.index + m[0].length > b.pt)?.[0];
  if (!name) return signal('user-error', 'E446: No file name under cursor');
  const beside = L.call('buffer-directory', [b]);
  const dirs = /^(\/|~\/)/.test(name) || typeof beside !== 'string' ? [''] : [beside.replace(/\/*$/, '/'), ''];
  for (const n of new Set([name, name.replace(/[.,]+$/, '')])) for (const dir of dirs)
    if (n && truthy(await L.call('file-exists-p', [dir + n]))) return await Ed.callWithEditorIO(intern('find-file'), [dir + n]);
  return signal('user-error', `E447: Can't find file "${name}" in path`);
});
put('evil-find-file-at-point', 'evil-jump', true);
function exCompleter(text: string) {
  const m = /^(\s*(?:%|'<,'>|[.$\d,;+\-]*)\s*)([a-zA-Z]*)(!?)(\s+(.*))?$/.exec(text);
  if (!m) return [];
  const [, pre, name, bang, sp, arg] = m;
  if (sp === undefined) return [...new Set(exTable().map(e => e.full))].filter(n => /^[a-z]/i.test(n) && n.startsWith(name)).sort().map(n => pre + n);
  const e = resolveEx(name);
  if (!e) return [];
  const kind = L.prop(e.cmd, 'evil-ex-complete');
  let items: string[] = [];
  if (kind === intern('file')) items = Ed.Store.list().concat(E.buffers.filter(x => x.file).map(x => x.file!)).map(x => x.replace(/[%#]/g, '\\$&').replace(/^!/, './!'));
  else if (kind === intern('buffer')) items = Ed.bufferNames();
  else if (kind === intern('option')) items = arr(L.get('evil-ex-option-names') ?? NIL) as string[];
  else if (kind === intern('function')) items = Ed.functionNames();
  const a = arg || '';
  // In a shell line only names that need no quotes.
  if (kind === intern('file') && (a[0] === '!' || bang && L.prop(e.cmd, 'evil-ex-shell-bang'))) items = items.filter(x => /^[\p{L}\p{N}_./@][\p{L}\p{N}_./+:@,-]*$/u.test(x));
  items = [...new Set(items)].sort();
  const words = a.split(' '), lastw = words.pop()!, head = words.length ? words.join(' ') + ' ' : '';
  return items.filter(x => x.startsWith(lastw)).map(x => `${pre}${name}${bang} ${head}${x}`);
}
const exLabel = (s: string) => (s.match(/(\S+)$/) || ['', ''])[1].replace(/^[%.$\d,;+\-'<>]+(?=[a-z])/i, '');
async function readExLine(onKeyboardLine?: (text: string) => void) {
  const b = cur(), st = stateOf(b);
  let init = '';
  if (st === 'visual') { EC.visualRange(b, true); init = "'<,'>"; }
  else if (E.prefixArg !== null) { const c = Ed.prefixNumeric(E.prefixArg); init = c === 1 ? '.' : `.,.+${c - 1}`; }
  return Ed.readMini(':', init, exCompleter, { history: E.exHistory, label: exLabel, match: c => c,
    kind: 'ex', keepOrder: true, noIndex: true, onKeyboardLine });
}
async function runExLine(s: string, discard?: EdKeyboardDiscard) {
  if (!s.trim()) return false;
  E.lastEx = s;
  await exExecute(s, discard);
  return false;
}
const evilEx = CMD('evil-ex', async () => [await readExLine()], 'COMMAND',
  'Read an ex command line and run it (:). A line that starts with ( is evaluated as Lisp.', ([s]: [string]) => runExLine(s));
Ed.keyboardEx = {
  command: evilEx,
  async run(discard) {
    let keyboardLine: string | undefined;
    const line = await readExLine(text => { keyboardLine = text; });
    return runExLine(line, keyboardLine === line ? discard : undefined);
  },
};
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
  // In the first field, a pattern, the delimiter is plain within [ ]; after \V or \M a [ is itself.
  const set = /\[\^?\]?(?:\\[\s\S]|\[:[a-z]+:\]|[^\]\\])*\]/y, plain = /^(?:[^\\]|\\[^VM])*\\[VM]/;
  while (parts.length < count && i <= arg.length) {
    if (!parts.length && arg[i] === '[' && !plain.test(cur2)) { set.lastIndex = i; const m = set.exec(arg); if (m) { cur2 += m[0]; i = set.lastIndex; continue; } }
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
CMD('evil-ex-normal', '', '', 'Type the keys of the argument in Normal state, once on each line of the range (:normal).', async () => {
  const b = cur(), arg = E.ex && E.ex.arg ? E.ex.arg : '';
  if (!arg) signal('user-error', 'E471: Argument required');
  const keys = textToKeys(arg);
  const lines = E.ex && E.ex.lines;
  const finish = () => {
    const w = cur(), st = stateOf(w);
    if (st === 'insert' || st === 'replace') { EC.setState(w, 'normal'); E.ins = null; if (w.pt > bol(w.rope, w.pt)) w.pt--; }
    else if (st === 'visual' || st === 'operator') EC.setState(w, 'normal');
    if (/^-- .* --$/.test(E.echo)) E.echo = ''; // the state the keys went through
  };
  const wasSup = E.suppressUndo; E.suppressUndo = true;
  const savedEx = E.ex, command = E.thisCommand; E.ex = null;
  try {
    if (!lines) { await EC.typeNormally(keys); finish(); return false; }
    const t = b.rope, marks: EdTempMarker[] = [], breaks: (EdTempMarker & { type: 'after' })[] = [];
    let ls = lineStartOf(t, lines[0]);
    /* The start of each line, and the line break before each and after the last. */
    breaks.push({ pos: Math.max(0, ls - 1), type: 'after' });
    for (let l = lines[0]; l <= lines[1]; l++) { const le = eol(t, ls); marks.push({ pos: ls }); breaks.push({ pos: le, type: 'after' }); if (le >= t.length) break; ls = le + 1; }
    for (const m of [...marks, ...breaks]) b.temps.add(m);
    try {
      for (const [i, m] of marks.entries()) {
        b.temps.delete(m);
        // A line that keeps its two breaks is there, whatever became of its text.
        if (m.dead && (breaks[i].dead || breaks[i + 1].dead)) continue;
        b.pt = m.dead ? breaks[i].pos + 1 : m.pos;
        b.temps.delete(breaks[i]);
        await EC.typeNormally(keys); finish();
      }
    } finally { for (const m of [...marks, ...breaks]) b.temps.delete(m); }
  } finally { E.suppressUndo = wasSup; E.ex = savedEx; E.thisCommand = command; }
  return false;
});
for (const n of ['evil-ex', 'evil-ex-normal'])
  put(n, 'evil-repeat', intern('abort'));
put('evil-ex-normal', 'evil-ex-address', intern('lines'));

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
  // Letters first: a long list is cut off at its end.
  const letter = (key: string) => +/^\p{L}/u.test(key);
  return [...seen].sort(([a], [b]) => letter(b) - letter(a) || a.localeCompare(b));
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
globalThis.EvilEx = { vimRegex, exExecute, resolveEx };
})();
