/* Editing extras that need the display or the key queue: avy jumps, pulse after a jump,
   electric pairs and balanced brackets in Lisp, fill-paragraph, centered view, bookmarks, the save hook, face colours. */
(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks, EC = globalThis.EvilCore;
const { intern, signal, truthy, listOf, arr, NIL } = L;
/* D and CMD as this file uses them: a procedure takes the argument array. */
type ExtrasPrim = (args: SchemeValue[]) => SchemeValue | void | Promise<SchemeValue | void>;
/* The interactive spec CMD takes. */
type ExtrasSpec = Parameters<LispApi['CMD']>[1];
/* A bookmark as storage keeps it. */
interface ExtrasBookmark { buffer: string; file: string | null; pt: number }
const { D, CMD }: {
  D: <F extends ExtrasPrim>(name: string, args: string, doc: string, fn: F) => F;
  CMD: <F extends ExtrasPrim>(name: string, spec: ExtrasSpec, args: string, doc: string, fn: F) => F;
} = L;
const cur = () => E.current;
const { bol, eol, lineNo } = Ed;
const str = (x: SchemeValue): string => { if (typeof x !== 'string') signal('wrong-type-argument', 'expected a string, got', x); return x as string; };

L.defvar('fill-column', 70, 'Column at which fill-paragraph wraps.');
L.defvar('avy-keys', 'asdfghjklqwertyuiopzxcvbnm', 'Letters used for avy labels, in order of preference.');
L.defvar('before-save-hook', NIL, 'Procedures called before a buffer is saved.');

/* ---------- avy: jump to a visible place by typing its label ---------- */
function visibleRange(w: EdWindow) {
  const b = w.buffer, t = b.rope;
  const lastLs = Ed.lineStartB(b, Math.max(1, w.lastLine || Ed.lineNoB(b, w.start)));
  return [w.start, eol(t, lastLs)];
}
function labelsFor(n: number) {
  const keys = String(L.get('avy-keys') || 'asdfghjkl');
  if (n <= keys.length) return [...keys].slice(0, n);
  const out: string[] = [];
  const single = Math.max(0, keys.length - Math.ceil((n - keys.length) / (keys.length - 1)));
  for (let i = 0; i < single && out.length < n; i++) out.push(keys[i]);
  for (let i = single; i < keys.length && out.length < n; i++) for (let j = 0; j < keys.length && out.length < n; j++) out.push(keys[i] + keys[j]);
  return out;
}
async function avyPick(positions: number[], w: EdWindow) {
  if (!positions.length) signal('user-error', 'No matches on screen');
  if (positions.length === 1) return positions[0];
  const labels = labelsFor(positions.length);
  let live = positions.map((p, i) => ({ p, label: labels[i] }));
  let typed = '';
  try {
    for (;;) {
      E.avy = { win: w, labels: new Map(live.map(x => [x.p, x.label.slice(typed.length)])) };
      const k = await Ed.nextKey();
      if (k === 'ESC' || k === 'C-g') Ed.quietQuit();
      const ch = Ed.keyChar(k);
      if (!ch) continue;
      typed += ch;
      live = live.filter(x => x.label.startsWith(typed));
      if (!live.length) signal('user-error', 'No match for ' + typed);
      if (live.length === 1 || live.every(x => x.label === typed)) return live[0].p;
    }
  } finally { E.avy = null; }
}
function jumpTo(p: number) { const b = cur(); EC.pushJump(b, b.pt); b.pt = p; pulse(b); }
function pulse(b: EdBuffer) { E.pulse = { b, ls: bol(b.rope, b.pt), t: Date.now() }; setTimeout(() => { if (E.pulse && Date.now() - E.pulse.t >= 350) { E.pulse = null; Ed.render(); } }, 400); }
CMD('avy-goto-char', async () => [await Ed.readChar('char: ')], 'char', 'Jump to a visible occurrence of CHAR, chosen by its label (SPC a).', async ([c]) => {
  const b = cur(), w = E.sel!, [s, e] = visibleRange(w), ch = L.chr(c)!.toLowerCase(), t = b.rope, out = [];
  for (let k = s; k <= e && k < t.length; k++) if (t.at(k)!.toLowerCase() === ch) out.push(k);
  jumpTo(await avyPick(out, w)); return false;
});
CMD('avy-goto-char-2', async () => { const a = await Ed.readChar('char 1: '); const b = await Ed.readChar('char 2: '); return [a, b]; }, 'c1 c2', 'Jump to a visible pair of characters.', async ([c1, c2]) => {
  const b = cur(), w = E.sel!, [s, e] = visibleRange(w), pair = (L.chr(c1)! + L.chr(c2)!).toLowerCase(), t = b.rope.slice(s, e + 2).toLowerCase(), out = [];
  for (let k = t.indexOf(pair); k >= 0 && s + k <= e; k = t.indexOf(pair, k + 1)) out.push(s + k);
  jumpTo(await avyPick(out, w)); return false;
});
CMD('avy-goto-line', '', '', 'Jump to a visible line, chosen by its label (SPC l).', async () => {
  const b = cur(), w = E.sel!, [s, e] = visibleRange(w), t = b.rope, out = [];
  for (let ls = bol(t, s); ls <= e; ) { out.push(ls); const le = eol(t, ls); if (le >= t.length) break; ls = le + 1; }
  const p = await avyPick(out, w); jumpTo(EC.firstNonBlank(b.rope, p)); return false;
});
CMD('avy-goto-symbol-1', async () => [await Ed.readChar('char: ')], 'char', 'Jump to a visible symbol that starts with CHAR (SPC s).', async ([c]) => {
  const b = cur(), w = E.sel!, [s, e] = visibleRange(w), ch = L.chr(c)!.toLowerCase(), t = b.rope, out = [];
  const sym = /[\p{L}\p{N}_\-!?*<>=+\/]/u;
  for (let k = s; k <= e && k < t.length; k++) if (t.at(k)!.toLowerCase() === ch && (k === 0 || !sym.test(t.at(k - 1)!))) out.push(k);
  jumpTo(await avyPick(out, w)); return false;
});
CMD('avy-goto-word-1', async () => [await Ed.readChar('char: ')], 'char', 'Jump to a visible word that starts with CHAR.', async ([c]) => L.call('avy-goto-symbol-1', [c]));
for (const n of ['avy-goto-char', 'avy-goto-char-2', 'avy-goto-line', 'avy-goto-symbol-1', 'avy-goto-word-1']) { L.put(intern(n), 'evil-jump', true); L.put(intern(n), 'evil-repeat', intern('abort')); }
D('pulse-line', '', 'Flash the line at point for a moment.', () => { pulse(cur()); return false; });
for (const n of ['evil-goto-line', 'evil-goto-first-line', 'evil-jump-backward', 'evil-jump-forward', 'evil-search-next', 'evil-search-previous', 'evil-goto-mark', 'evil-goto-mark-line', 'consult-line', 'consult-imenu'])
  L.addHook('post-command-pulse', intern(n));
const prevPost = H.postCommand;
H.postCommand = (def, b, failed) => {
  if (prevPost) prevPost(def, b, failed);
  if (failed || E.depth > 0) return;
  const s = L.cmdSym(def);
  if (arr(L.get('post-command-pulse') ?? NIL).includes(s)) pulse(E.current);
};

/* ---------- electric pairs in Insert state, and balanced brackets in Lisp buffers ---------- */
const PAIRS: Record<string, string> = { '(': ')', '[': ']', '{': '}', '"': '"' };
/* A buffer of Lisp code that keeps its brackets balanced: a buffer of a Lisp dialect, not a minibuffer, with
   electric-pair-mode on (SPC t e turns it all off). */
const lispBrackets = (b: EdBuffer) => Ed.isLisp(b) && !b.minibuf && !b.readOnly && truthy(L.get('electric-pair-enabled'));
const dia = (b: EdBuffer) => Ed.lispDialect(b) || 'scheme';
const unbalanced = () => signal('user-error', 'That would unbalance the brackets');
/* Replace FROM..TO with TEXT and put point at PT, or refuse when that leaves the brackets unbalanced. SPAN is
   balanceSpan's. */
function balancedEdit(b: EdBuffer, span: [number, number], from: number, to: number, text: string, pt: number) {
  if (!Ed.keepsBalance(b.rope, Ed.lexOf(b)!, span, from, to, text, dia(b))) unbalanced();
  Ed.replaceText(b, from, to, text); b.pt = pt;
}
/* Type CH at point in a Lisp buffer (ESC the character read after a backslash), keeping the brackets balanced;
   false when the text around point is not balanced to begin with, for the caller to insert CH as typed.
   In code ( and [ (and { in Clojure) insert a pair, with a blank between it and an atom next to it; ) and ] (and })
   move out of the list around point; " inserts an empty string; ; before more code on the line puts that code on a line of its own;
   | after # opens and closes a #| |# comment. In a string " inserts \", or steps over the closing quote. A
   backslash comes with the character after it. Anything else is inserted as typed, if that keeps the brackets
   balanced. Point between a backslash and the character it escapes is taken past that character first. */
function lispSelfInsert(b: EdBuffer, ch: string, esc: string | null) {
  const t = b.rope, cls = Ed.lexOf(b)!, n = t.length;
  let p = b.pt;
  if (p > 0 && p < n && Ed.escapingAt(t, cls, p - 1)) p++;
  const span = Ed.balanceSpan(t, cls, p, p, dia(b));
  if (!span) return false;
  const put = (text: string, at = text.length) => balancedEdit(b, span, p, p, text, p + at);
  const prev = p > 0 ? t.charAt(p - 1) : '', next = p < n ? t.charAt(p) : '';
  if (ch === '\\' && esc !== null && !Ed.inCommentAt(t, cls, p)) return put('\\' + esc), true;
  if (Ed.inStringAt(t, cls, p)) {
    const s = Ed.stringAt(t, cls, p - 1)!;
    if (ch === '"' && s[2] && p === s[1] - 1) b.pt = p + 1;
    else put(ch === '"' ? '\\"' : ch);
    return true;
  }
  if (Ed.inCommentAt(t, cls, p)) return put(ch), true;
  const braces = dia(b) === 'clojure';
  if (ch === '(' || ch === '[' || (braces && ch === '{')) {
    let q = p; while (q > 0 && !/[\s()[\]{}";'`,]/.test(t.charAt(q - 1))) q--;
    /* No blank after a # prefix (#( #u8( #s(, Clojure's #{ and #?( ), as the reader takes it with its list. */
    const hash = q < p && t.charAt(q) === '#' && !t.slice(q, p).includes('\\');
    const pre = prev && !/[\s([{`',@~]/.test(prev) && !hash ? ' ' : '';
    const post = next && !/[\s)\]}]/.test(next) ? ' ' : '';
    put(pre + ch + PAIRS[ch] + post, pre.length + 1);
  } else if (ch === ')' || ch === ']' || (braces && ch === '}')) {
    const e = Ed.upListForward(t, cls, p);
    if (e === null) signal('user-error', 'No list to close here');
    b.pt = e!;
  } else if (ch === '"') put('""', 1);
  else if (ch === ';' && prev !== '#') {
    let code = false;
    for (let k = p, e = Ed.eol(t, p); k < e && !code; k++) code = !/\s/.test(t.charAt(k)) && cls[k] !== Ed.C.CMT;
    if (!code) return put(';'), true;
    put(';\n', 1);
    const at = b.pt; b.pt = at + 1; Ed.indentLine(b); b.pt = at;
  } else if (ch === '|' && prev === '#') put('||#', 1);
  else put(ch);
  return true;
}
{
  const sic = L.toFn(intern('self-insert-command'));
  /* A backslash typed in Lisp code or a string reads the character it escapes, so the two go in together. A key
     that is no character (ESC, C-g, <left>) inserts nothing and is run as typed, so ESC still leaves Insert state. */
  const spec = async () => {
    const args = await Ed.specArgs(sic.interactive as string);
    const b = cur(), ch = L.chr(L.get('last-command-event'));
    if (ch === '\\' && lispBrackets(b) && EC.stateOf(b) !== 'replace' && !Ed.inCommentAt(b.rope, Ed.lexOf(b)!, b.pt)) {
      const k = await Ed.nextKey(), c = Ed.keyChar(k);
      if (c === null) { Ed.unreadKeys([k], E.lastKeyReal); args.push(false); } else args.push(L.mkchar(c));
    }
    return args;
  };
  CMD('self-insert-command', spec, sic.params!, sic.doc!, ([n, esc]) => {
    const b = cur(), ch = L.chr(L.get('last-command-event'));
    const st = EC.stateOf(b);
    const count = Math.max(1, L.absent(n) ? 1 : n as number);
    if (esc === false) return false;
    if (ch && st === 'replace' && lispBrackets(b)) {
      /* Replace state overwrites the character at point, as evil-core's command does, or inserts at a line's end:
         each such edit is judged by the guard first and refused when it would unbalance the brackets. */
      for (let k = 0; k < count; k++) {
        const t = b.rope, cls = Ed.lexOf(b)!, p = b.pt;
        const to = p < t.length && t.charAt(p) !== '\n' && ch !== '\n' ? p + 1 : p;
        const span = Ed.balanceSpan(t, cls, p, to, dia(b));
        if (span && !Ed.keepsBalance(t, cls, span, p, to, ch, dia(b))) unbalanced();
        sic([1]);
      }
      return false;
    }
    if (ch && st !== 'replace' && lispBrackets(b)) {
      const e = esc === undefined ? null : L.chr(esc);
      let done = 0;
      while (done < count && lispSelfInsert(b, ch, e)) done++;
      if (done === count) return false;
      if (e !== null) { Ed.insertText(b, '\\' + e); return false; }
      if (done) return sic([count - done]);
    }
    if (truthy(L.get('electric-pair-enabled')) && st !== 'replace' && ch && (ch in PAIRS || ch === ')' || ch === ']' || ch === '}') && !b.readOnly) {
      const next = b.rope.at(b.pt), prev = b.rope.at(b.pt - 1);
      if (count === 1) {
        if ((ch === ')' || ch === ']' || ch === '}') && next === ch) { b.pt++; return false; }
        if (ch === '"' && next === '"' && prev !== '\\') { b.pt++; return false; }
        if (ch in PAIRS && !(ch === '"' && /[\p{L}\p{N}]/u.test(prev || ''))) {
          Ed.insertText(b, ch + PAIRS[ch]); b.pt--; return false;
        }
      }
    }
    return sic([n]);
  });
}
/* DEL in Replace state puts back the character the last replacement took, before point wherever point now is: in a
   Lisp buffer that edit is judged by the guard too, and refused, the character kept for a later DEL, when it would
   unbalance the brackets. */
{
  const rb = L.toFn(intern('evil-replace-backspace'));
  CMD('evil-replace-backspace', '', '', rb.doc!, () => {
    const b = cur(), replaced = E.ins ? E.ins.replaced : [];
    if (lispBrackets(b) && b.pt > 0 && replaced.length) {
      const t = b.rope, cls = Ed.lexOf(b)!, p = b.pt, old = replaced[replaced.length - 1];
      const span = Ed.balanceSpan(t, cls, p - 1, p, dia(b));
      if (span && !Ed.keepsBalance(t, cls, span, p - 1, p, old ?? '', dia(b))) unbalanced();
    }
    return rb([]);
  });
}
/* The ad hoc toggles are minor modes (R4.25). Each one's state is its -enabled variable. */
Ed.defineMinorMode({ name: 'rainbow-delimiters-mode', global: true, init: true, pretty: 'Rainbow delimiters', doc: 'Toggle colouring parentheses by depth in Scheme buffers. The state is rainbow-delimiters-enabled.' });
Ed.defineMinorMode({ name: 'electric-pair-mode', global: true, init: true, pretty: 'Electric pairs', doc: 'Toggle inserting the closing bracket or quote when you type the opening one. The state is electric-pair-enabled.' });
/* The #| |# comment whose #| or |# holds the character at K, as [START, END], or null. The comment starts where its
   run of comment classes does, and ends at the first |# after its #|, as the lexer reads it. */
function blockCommentAt(t: EdText, cls: ArrayLike<number>, k: number): [number, number] | null {
  if (cls[k] !== Ed.C.CMT || (t.charAt(k) !== '#' && t.charAt(k) !== '|')) return null;
  let s = k; while (s > 0 && cls[s - 1] === Ed.C.CMT) s--;
  if (t.charAt(s) !== '#' || t.charAt(s + 1) !== '|') return null;
  const c = t.indexOf('|#', s + 2);
  return c >= 0 && (k <= s + 1 || k === c || k === c + 1) ? [s, c + 2] : null;
}
/* The text a deletion at point takes in a Lisp buffer, as [FROM, TO]: the character before point (FORWARD #f) or
   after it, widened to the whole list when it is a bracket, to the whole string when it is a string's quote, to
   both characters of a backslash escape, to the whole of a character literal and to the whole #| |# comment when it
   is a character of the comment's #| or |#. A forward deletion of a list's closing bracket or a string's closing
   quote from inside deletes nothing: it gives the position of the list's opening bracket or the string's opening
   quote, for point to move to, as lispy's C-d does (lispy-delete-sexp-from-within nil). */
function lispDeletion(t: EdText, cls: ArrayLike<number>, p: number, forward: boolean): [number, number] | number {
  const k = forward ? p : p - 1, c = t.charAt(k);
  /* In code a # or ? before the backslash (#\( ?\() makes a character literal of it, taken whole. */
  const escape = (s: number): [number, number] =>
    !Ed.inStringAt(t, cls, s + 1) && s > 0 && (t.charAt(s - 1) === '#' || t.charAt(s - 1) === '?') && (s === 1 || /[\s()[\]";'`,]/.test(t.charAt(s - 2))) ? [s - 1, s + 2] : [s, s + 2];
  if ((c === '#' || c === '?') && Ed.escapingAt(t, cls, k + 1) && !Ed.inStringAt(t, cls, k + 1) && (k === 0 || /[\s()[\]";'`,]/.test(t.charAt(k - 1))))
    return [k, Ed.forwardSexp(t, cls, k) ?? k + 3];
  if (Ed.escapingAt(t, cls, k)) return escape(k);
  if (Ed.escapingAt(t, cls, k - 1)) return escape(k - 1);
  if (cls[k] === Ed.C.PAR) {
    if (c === '(' || c === '[' || c === '{') {
      const e = Ed.forwardSexp(t, cls, k);
      if (e !== null) { let s = k; while (s > 0 && cls[s - 1] === Ed.C.QUO) s--; return [forward ? k : s, e]; }
    } else if (forward) {
      const s = Ed.upList(t, cls, p);
      if (s !== null) return s;
    } else {
      const s = Ed.backwardSexp(t, cls, k + 1);
      if (s !== null) return [s, k + 1];
    }
  }
  const block = blockCommentAt(t, cls, k);
  if (block) return block;
  if (c === '"') {
    const s = Ed.stringAt(t, cls, k);
    if (s && s[2] && forward && k === s[1] - 1 && k > s[0]) return s[0];
    if (s && s[2] && (k === s[0] || k === s[1] - 1)) return [s[0], s[1]];
  }
  return [k, k + 1];
}
D('electric-pair-delete', '&optional N FORWARD', `Delete as DEL (FORWARD #f) or C-d does when that is not plain: return #t if it did.
In a Lisp buffer with electric-pair-mode on, the N characters before or after point go one at a time (a negative N the
other way), a bracket taking its whole list, a string's quote its whole string, a backslash escape both its characters;
C-d on a list's closing bracket or a string's closing quote from inside moves point to the list's or string's start
and deletes nothing, ending the count there; a deletion that would leave the brackets unbalanced is refused.
Elsewhere, DEL between an empty pair of brackets or quotes deletes both.`, ([n, fwd]) => {
  const b = cur();
  let forward = truthy(fwd ?? false), count = L.absent(n) ? 1 : n as number;
  if (b.markActive) return false;
  if (lispBrackets(b) && count !== 0) {
    if (count < 0) { forward = !forward; count = -count; }
    for (let k = 0; k < count; k++) {
      const t = b.rope, cls = Ed.lexOf(b)!, p = b.pt;
      if (forward ? p >= t.length : p <= 0) signal(forward ? 'end-of-buffer' : 'beginning-of-buffer');
      const d = lispDeletion(t, cls, p, forward);
      const span = typeof d === 'number' ? Ed.balanceSpan(t, cls, p, p, dia(b)) : Ed.balanceSpan(t, cls, d[0], d[1], dia(b));
      if (!span) { if (k === 0) return false; Ed.deleteText(b, forward ? p : p - 1, forward ? p + 1 : p); continue; }
      if (typeof d === 'number') { b.pt = d; break; }
      balancedEdit(b, span, d[0], d[1], '', d[0]);
    }
    return true;
  }
  const prev = b.rope.at(b.pt - 1), next = b.rope.at(b.pt);
  if (!forward && count === 1 && truthy(L.get('electric-pair-enabled')) && prev! in PAIRS && PAIRS[prev!] === next && !b.readOnly) { Ed.deleteText(b, b.pt - 1, b.pt + 1); return true; }
  return false;
});
/* RET in a Lisp buffer: the text to put after the new line's indentation. Inside a ; comment with more of it after
   point, the comment goes on there, with its run of ; and a blank, so the rest of the comment stays a comment; else
   the empty string. Point between a backslash and the character it escapes is taken past that character first, and
   a new line that would still unbalance the brackets (between the # and ; of a datum comment) is refused. */
D('lisp-newline-prefix', '', 'The text RET puts after the new line\'s indentation in a Lisp buffer: the comment\'s ; and a blank inside a ; comment with more of it after point, else "". Refuses a new line that would unbalance the brackets.', () => {
  const b = cur();
  if (!lispBrackets(b)) return '';
  const t = b.rope, cls = Ed.lexOf(b)!;
  if (b.pt > 0 && b.pt < t.length && Ed.escapingAt(t, cls, b.pt - 1)) b.pt++;
  const p = b.pt;
  let prefix = '';
  if (Ed.inCommentAt(t, cls, p) && !/^\s*$/.test(t.slice(p, Ed.eol(t, p)))) {
    let s = p - 1; while (s > 0 && cls[s - 1] === Ed.C.CMT && t.charAt(s - 1) !== '\n') s--;
    const m = /^;+/.exec(t.slice(s, p));
    if (m) prefix = m[0] + ' ';
  }
  const span = Ed.balanceSpan(t, cls, p, p, dia(b));
  if (span && !Ed.keepsBalance(t, cls, span, p, p, '\n' + prefix, dia(b))) unbalanced();
  return prefix;
});

/* ---------- structural editing of Lisp code (lispy--edit, for scm/lispy.scm's commands) ----------
   Point is taken as the Normal-state cursor shows it: on the character after point. Each edit moves brackets
   whole (with their quote prefixes) or takes whole expressions, read off the lexer's classes, so brackets in
   strings, comments and character literals are never moved and a balanced buffer stays balanced. A step with
   nothing to act on ends a count, and is refused when it is the first. The lines an edit moved are indented again. */
const LC = Ed.C;
const isOpenCh = (c: string) => c === '(' || c === '[' || c === '{';
const openAt = (t: EdText, cls: ArrayLike<number>, k: number) => k >= 0 && k < t.length && cls[k] === LC.PAR && isOpenCh(t.charAt(k));
const closeAt = (t: EdText, cls: ArrayLike<number>, k: number) => k >= 0 && k < t.length && cls[k] === LC.PAR && !isOpenCh(t.charAt(k));
/* The start of the quote prefixes (' ` , @ #) before K. */
const prefixStart = (cls: ArrayLike<number>, k: number) => { while (k > 0 && cls[k - 1] === LC.QUO) k--; return k; };
/* The start of the # prefix that belongs to the bracket at O, O when it has none: from the last # in the quote
   prefixes before it (#( #'( #s( #?( #?@( #{), which the reader takes with the bracket as one token. The quotes
   before that # (' ` , ,@) stand apart, as before an atom. No edit parts a bracket from its #: what it put after a
   lone # would read as another token (##( #| #_ #; #c). */
function bracketStart(t: EdText, cls: ArrayLike<number>, o: number) {
  for (let k = o - 1; k >= 0 && cls[k] === LC.QUO; k--) if (t.charAt(k) === '#') return k;
  return o;
}
const scanFail = (): never => signal('scan-error');
const refuse = (msg: string): never => signal('user-error', msg);
/* The closing bracket of the list that opens at O; the opening bracket of the one that closes at C. */
function closeOf(t: EdText, cls: ArrayLike<number>, o: number) { const e = Ed.forwardSexp(t, cls, o); return e === null ? scanFail() : e - 1; }
function openOf(t: EdText, cls: ArrayLike<number>, c: number) {
  let s = Ed.backwardSexp(t, cls, c + 1); if (s === null) return scanFail();
  while (cls[s] === LC.QUO) s++;
  return s;
}
/* The opening bracket of the list around position P, or null at top level. */
const listAround = (t: EdText, cls: ArrayLike<number>, p: number) => Ed.upList(t, cls, p);
/* The expression the cursor at P is on, as [START, END], START before its quote prefixes: the string around it, the
   list whose bracket it is on, the atom or character literal it is in, or on a blank or a comment the next
   expression in the same list; null when there is none. */
function sexpAt(t: EdText, cls: ArrayLike<number>, p: number): [number, number] | null {
  if (p > 0 && Ed.escapingAt(t, cls, p - 1)) p--;
  if (p >= t.length) return null;
  const s = Ed.stringAt(t, cls, p);
  if (s) return [prefixStart(cls, s[0]), s[1]];
  if (closeAt(t, cls, p)) return [prefixStart(cls, openOf(t, cls, p)), p + 1];
  if (openAt(t, cls, p)) return [prefixStart(cls, p), closeOf(t, cls, p) + 1];
  const e = Ed.forwardSexp(t, cls, p);
  if (e === null) return null;
  const a = Ed.backwardSexp(t, cls, e);
  return a === null ? null : [a, e];
}
const blanks = /^[ \t]*/;
/* Whether two pieces of code put side by side would run together into one atom; ESC when L ends in an escaped
   blank (the space of Emacs Lisp's ?\ , Scheme's #\  or Clojure's \ ), which is code, not a blank. A quote
   character ending L runs on as well: splice takes a list's quote prefixes away with its brackets, so one left
   before them belongs to an atom (a#, ?', or #?@ where the dialect reads that as an atom), which what came after
   would join (#?@#| opens no comment). */
const runTogether = (l: string, r: string, esc = false) => (esc || /[^\s([{]$/.test(l)) && /^[^\s)\]}]/.test(r);
/* Indent again, as Lisp, each line that starts after S and before E, but blank ones; point stays on its character
   (or goes to the first non-blank when it was in the indentation). */
function reindent(b: EdBuffer, s: number, e: number) {
  let pt = b.pt;
  for (let nl = b.rope.indexOf('\n', s); nl >= 0 && nl + 1 < e; nl = b.rope.indexOf('\n', nl + 1)) {
    const t = b.rope, ls = nl + 1;
    let ie = ls; while (ie < t.length && (t.charAt(ie) === ' ' || t.charAt(ie) === '\t')) ie++;
    if (ie >= t.length || t.charAt(ie) === '\n') continue;
    const len = t.length;
    b.pt = ls; Ed.indentLine(b);
    const d = b.rope.length - len;
    e += d;
    if (pt >= ie) pt += d; else if (pt >= ls) pt = ie + d;
  }
  b.pt = pt;
}
const isBlank = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
/* Whether the character at K is an escaped blank: the space of ?\  or #\ , a character literal's, which an edit
   trimming blanks keeps, or the bracket put after it would join the literal. blankAt: a blank that is not;
   spaceAt: a space or tab that is not (the trims that keep the newline ending a comment). */
const escapedBlank = (t: EdText, cls: ArrayLike<number>, k: number) => k > 0 && isBlank(t.charAt(k)) && Ed.escapingAt(t, cls, k - 1);
const blankAt = (t: EdText, cls: ArrayLike<number>, k: number) => isBlank(t.charAt(k)) && !escapedBlank(t, cls, k);
const spaceAt = (t: EdText, cls: ArrayLike<number>, k: number) => (t.charAt(k) === ' ' || t.charAt(k) === '\t') && !escapedBlank(t, cls, k);
/* The end of the list that opens at O, in the buffer as it is now. */
const listEnd = (b: EdBuffer, o: number) => closeOf(b.rope, Ed.lexOf(b)!, o) + 1;
/* The list a slurp or barf acts on: the one whose bracket the cursor is on, else the one around it. */
function sideList(t: EdText, cls: ArrayLike<number>, p: number): [number, boolean, boolean] {
  if (openAt(t, cls, p)) return [p, true, true];
  if (closeAt(t, cls, p)) return [openOf(t, cls, p), false, true];
  const o = listAround(t, cls, p);
  return o === null ? refuse('Not in a list') : [o, false, false];
}
/* Slurp (lispyville-slurp): the list takes in the expression before its opening bracket, the cursor on that bracket
   and moving with it, or the one after its closing bracket, the cursor on that bracket or inside the list (where it
   stays); N times. As lispy-slurp: a blank between what it takes and the list's elements, unless that starts a line. */
function slurp(b: EdBuffer, n: number) {
  let [o, front, on] = sideList(b.rope, Ed.lexOf(b)!, b.pt), done = 0;
  for (; done < n; done++) {
    const t = b.rope, cls = Ed.lexOf(b)!, q = prefixStart(cls, o), c = closeOf(t, cls, o);
    if (front) {
      const s = Ed.backwardSexp(t, cls, q);
      if (s === null) break;
      let me = q;
      if (c === o + 1) while (me > s && spaceAt(t, cls, me - 1)) me--;
      const mid = t.slice(s, me) + (c !== o + 1 && !blankAt(t, cls, q - 1) ? ' ' : '');
      const head = t.slice(q, o + 1);
      Ed.replaceText(b, s, o + 1, head + mid);
      o = s + head.length - 1; b.pt = o;
    } else {
      const e = Ed.forwardSexp(t, cls, c + 1);
      if (e === null) break;
      let mid = t.slice(c + 1, e).replace(blanks, '');
      if (c !== o + 1 && mid[0] !== '\n') mid = ' ' + mid;
      const pt = b.pt;
      Ed.replaceText(b, c, e, mid + t.charAt(c));
      b.pt = on ? c + mid.length : pt;
    }
    reindent(b, prefixStart(Ed.lexOf(b)!, o), listEnd(b, o));
  }
  if (!done) refuse('Nothing to slurp');
}
/* Barf (lispyville-barf): the list puts out its first element, its opening bracket moving past it with the cursor
   on it, or its last element, the closing bracket moving back past it with the cursor on it, or from inside the
   list with the cursor where it was; N times. The comments before the last element go out with it. */
function barf(b: EdBuffer, n: number) {
  let [o, front, on] = sideList(b.rope, Ed.lexOf(b)!, b.pt), done = 0;
  for (; done < n; done++) {
    const t = b.rope, cls = Ed.lexOf(b)!, q = prefixStart(cls, o), c = closeOf(t, cls, o);
    let reach: number;
    if (front) {
      const fe = Ed.forwardSexp(t, cls, o + 1);
      if (fe === null) break;
      let k = fe; while (k < c && isBlank(t.charAt(k))) k++;
      let first = t.slice(o + 1, k).replace(/^\s*/, '');
      if (!blankAt(t, cls, k - 1)) first += ' ';
      const head = t.slice(q, o + 1);
      Ed.replaceText(b, q, k, first + head);
      o = q + first.length + head.length - 1; b.pt = o;
      reach = listEnd(b, o);
    } else {
      const ls = Ed.backwardSexp(t, cls, c);
      if (ls === null) break;
      let j = ls;
      for (;;) {
        while (j > o + 1 && blankAt(t, cls, j - 1)) j--;
        if (j > o + 1 && cls[j - 1] === LC.CMT) { while (j > o + 1 && cls[j - 1] === LC.CMT) j--; continue; }
        break;
      }
      const pt = b.pt, gap = j === o + 1 && !isBlank(t.charAt(j)) ? ' ' : '';
      Ed.replaceText(b, j, c + 1, t.charAt(c) + gap + t.slice(j, c));
      b.pt = on ? j : pt >= j ? pt + 1 + gap.length : pt;
      // To the end of the line the element went out on: the line after a trailing comment's newline too.
      reach = eol(b.rope, c + 1 + gap.length);
    }
    reindent(b, prefixStart(Ed.lexOf(b)!, o), reach);
  }
  if (!done) refuse('Nothing to barf');
}
/* Raise (lispy-raise-sexp, and with LIST lispyville-raise-list): the expression at the cursor, or with LIST the list
   around it, takes the place of the list around it, N times; the cursor keeps its place in what was raised. */
function raise(b: EdBuffer, n: number, list: boolean) {
  const t0 = b.rope, cls0 = Ed.lexOf(b)!;
  let s: number, done = 0;
  if (list) { const o = listAround(t0, cls0, b.pt); if (o === null) return refuse('Not in a list'); s = prefixStart(cls0, o); }
  else { const x = sexpAt(t0, cls0, b.pt); if (!x) return refuse('No expression here'); s = x[0]; }
  for (; done < n; done++) {
    const t = b.rope, cls = Ed.lexOf(b)!, o = listAround(t, cls, s);
    if (o === null) break;
    const e = Ed.forwardSexp(t, cls, s)!, c = closeOf(t, cls, o), text = t.slice(s, e), h = bracketStart(t, cls, o);
    const off = Math.max(0, b.pt - s);
    // The list goes from its bracket's # on; its other quote prefixes stay, as lispy-raise-sexp keeps them.
    Ed.replaceText(b, h, c + 1, text);
    s = h; b.pt = s + off;
    reindent(b, s, s + text.length);
  }
  if (!done) refuse('No list to raise out of');
}
/* Splice (lispy-splice): the brackets of the list whose bracket the cursor is on, or of the one around it, go, with
   its quote prefixes and the blanks just inside it. The cursor goes to the first element (from the opening
   bracket), the last (from the closing one), or stays on its character. */
function splice(b: EdBuffer) {
  const t = b.rope, cls = Ed.lexOf(b)!, p = b.pt;
  const o = openAt(t, cls, p) ? p : closeAt(t, cls, p) ? openOf(t, cls, p) : listAround(t, cls, p);
  if (o === null) return refuse('Not in a list');
  const q = prefixStart(cls, o), c = closeOf(t, cls, o), lead = blanks.exec(t.slice(o + 1, c))![0].length;
  let ie = c; while (ie > o + 1 + lead && spaceAt(t, cls, ie - 1)) ie--;
  const inner = t.slice(o + 1 + lead, ie), l = t.charAt(q - 1), r = t.charAt(c + 1);
  const gl = runTogether(l, inner || r, escapedBlank(t, cls, q - 1)) ? ' ' : '';
  const gr = inner && runTogether(inner, r, escapedBlank(t, cls, ie - 1)) ? ' ' : '';
  Ed.replaceText(b, q, c + 1, gl + inner + gr);
  const from = q + gl.length, last = from + Math.max(0, inner.length - 1);
  b.pt = p === o ? from : p === c ? last : Math.min(Math.max(from, from + p - (o + 1) - lead), last);
  reindent(b, q, q + gl.length + inner.length + gr.length);
}
/* Wrap (lispy-wrap-round): the expression at the cursor goes in a new list, point after its opening bracket and
   before a blank, where the head is typed. */
function wrap(b: EdBuffer) {
  const t = b.rope, x = sexpAt(t, Ed.lexOf(b)!, b.pt);
  if (!x) return refuse('No expression here');
  const text = t.slice(x[0], x[1]);
  Ed.replaceText(b, x[0], x[1], '( ' + text + ')');
  b.pt = x[0] + 1;
  reindent(b, x[0], x[0] + text.length + 3);
}
/* Convolute (lispy-convolute-sexp): S, the list whose opening bracket the cursor is on or the one around it, sits in
   a list I, itself in a list O. What comes before S in I and what comes before I in O change places, and so do
   what follows S in I and what follows I in O, as lispy-convolute moves them: (A (B S C) D) becomes
   (B (A S D) C). The cursor goes to the opening bracket of the new inner list. */
function convolute(b: EdBuffer) {
  const t = b.rope, cls = Ed.lexOf(b)!, p = b.pt, deep = () => refuse('Not enough depth to convolute');
  const so = openAt(t, cls, p) ? p : listAround(t, cls, p);
  if (so === null) return deep();
  const ss = prefixStart(cls, so), se = closeOf(t, cls, so) + 1, i = listAround(t, cls, ss);
  if (i === null) return deep();
  const iq = prefixStart(cls, i), ic = closeOf(t, cls, i), o = listAround(t, cls, iq);
  if (o === null) return deep();
  const oq = prefixStart(cls, o), oc = closeOf(t, cls, o);
  const ip = t.slice(iq, i + 1), before = t.slice(i + 1, ss), op = t.slice(oq, o + 1), outer = t.slice(o + 1, iq);
  const text = ip + before + op + outer + t.slice(ss, se) + t.slice(ic + 1, oc) + t.charAt(oc) + t.slice(se, ic) + t.charAt(ic);
  Ed.replaceText(b, oq, oc + 1, text);
  b.pt = oq + ip.length + before.length + op.length - 1;
  reindent(b, oq, oq + text.length);
}
/* Clone (lispy-clone): N copies of the expression at the cursor, each on a line of its own after it, a blank line
   between them for a form in column 0; the cursor stays on the original. */
function clone(b: EdBuffer, n: number) {
  const t = b.rope, x = sexpAt(t, Ed.lexOf(b)!, b.pt);
  if (!x) return refuse('No expression here');
  const add = ((x[0] === bol(t, x[0]) ? '\n\n' : '\n') + t.slice(x[0], x[1])).repeat(n), pt = b.pt;
  Ed.replaceText(b, x[1], x[1], add);
  b.pt = pt;
  reindent(b, x[1], x[1] + add.length);
}
/* The text between two lists being joined: what lay between them, or a blank when nothing did, and nothing when
   only blanks did and one of them is empty. */
const joint = (mid: string, empty: boolean) => (/^\s*$/.test(mid) ? (empty ? '' : mid || ' ') : mid);
/* Join (lispy-join): on an opening bracket, the list with the one before it; on a closing bracket, with the one
   after it; in a string, the string with the one before it, or else after it, when only blanks lie between. The
   first list's opening bracket and the second's closing one stay, so both must be of one kind with one # prefix
   (a list does not join a vector, #( or #{), checked before anything changes. The cursor goes to
   the joined list's bracket on its side, or stays on its character in a string. */
function join(b: EdBuffer) {
  const t = b.rope, cls = Ed.lexOf(b)!, p = b.pt, str = Ed.stringAt(t, cls, p);
  if (str) {
    const [s0, e0, closed] = str;
    let k = s0; while (k > 0 && isBlank(t.charAt(k - 1))) k--;
    const prev = k > 0 && t.charAt(k - 1) === '"' ? Ed.stringAt(t, cls, k - 1) : null;
    if (prev && prev[2] && prev[1] === k) { Ed.replaceText(b, k - 1, s0 + 1, ''); b.pt = p > s0 ? p - (s0 + 2 - k) : k - 1; return; }
    let m = e0; while (m < t.length && isBlank(t.charAt(m))) m++;
    const next = closed && t.charAt(m) === '"' ? Ed.stringAt(t, cls, m) : null;
    if (next && next[0] === m && next[2]) { Ed.replaceText(b, e0 - 1, m + 1, ''); b.pt = Math.min(p, e0 - 1); return; }
    return refuse('Nothing to join here');
  }
  let o1: number, c1: number, o2: number;
  if (openAt(t, cls, p)) {
    const s = Ed.backwardSexp(t, cls, prefixStart(cls, p)), e = s === null ? null : Ed.forwardSexp(t, cls, s);
    if (e === null || !closeAt(t, cls, e - 1)) return refuse('No list to join with');
    o1 = openOf(t, cls, e - 1); c1 = e - 1; o2 = p;
  } else if (closeAt(t, cls, p)) {
    const e = Ed.forwardSexp(t, cls, p + 1);
    if (e === null || !closeAt(t, cls, e - 1)) return refuse('No list to join with');
    o1 = openOf(t, cls, p); c1 = p; o2 = openOf(t, cls, e - 1);
  } else return refuse('Nothing to join here');
  const h1 = bracketStart(t, cls, o1), h2 = bracketStart(t, cls, o2);
  if (t.slice(h1, o1 + 1) !== t.slice(h2, o2 + 1)) return refuse('The lists are of different kinds');
  // The second list's # goes with its bracket; its other quote prefixes stay, before its first element.
  const empty = c1 === o1 + 1 || closeAt(t, cls, o2 + 1), mid = joint(t.slice(c1 + 1, h2), empty);
  Ed.replaceText(b, c1, o2 + 1, mid);
  const end = listEnd(b, o1);
  b.pt = p === o2 ? o1 : end - 1;
  reindent(b, prefixStart(Ed.lexOf(b)!, o1), end);
}
/* Split (lispy-split): the list around the cursor becomes two at the cursor (or at the start of the atom it is in),
   the second on the next line with the first's quote prefixes and brackets, the blanks at the cut going; in a
   string, the string becomes two, the second on the next line. The cursor goes to the second. */
function split(b: EdBuffer) {
  const t = b.rope, cls = Ed.lexOf(b)!;
  let p = b.pt;
  if (Ed.inStringAt(t, cls, p)) {
    if (p > 0 && Ed.escapingAt(t, cls, p - 1)) p++;
    Ed.replaceText(b, p, p, '"\n"');
    b.pt = p + 2;
    reindent(b, p, p + 3);
    return;
  }
  if (Ed.inCommentAt(t, cls, p)) return refuse('Cannot split a comment');
  const x = closeAt(t, cls, p) ? null : sexpAt(t, cls, p);
  if (x && x[0] < p) p = x[0];
  const o = listAround(t, cls, p);
  if (o === null) return refuse('Not in a list');
  const q = prefixStart(cls, o), c = closeOf(t, cls, o);
  let p0 = p; while (p0 > o + 1 && blankAt(t, cls, p0 - 1)) p0--;
  // The walk back may end in a line comment (on its newline, or in the blanks ending it): the cut goes after that
  // line, so the new bracket is code, not comment.
  if (p0 < p && Ed.inCommentAt(t, cls, p0)) p0 = eol(t, p0) + 1;
  let p1 = p; while (p1 < c && isBlank(t.charAt(p1))) p1++;
  const head = t.slice(q, o + 1);
  Ed.replaceText(b, p0, p1, t.charAt(c) + '\n' + head);
  b.pt = p0 + 2;
  reindent(b, q, listEnd(b, p0 + 2 + head.length - 1));
}
const LISPY: Record<string, (b: EdBuffer, n: number) => void> = {
  slurp, barf, raise: (b, n) => raise(b, n, false), 'raise-list': (b, n) => raise(b, n, true), splice, wrap, convolute, clone, join, split };
D('lispy--edit', 'OP &optional N', `Edit the Lisp code at point by its structure, for scm/lispy.scm's commands: OP is slurp, barf,
raise, raise-list, splice, wrap, convolute, clone, join or split, N the count of the ones that take one (1 when
absent or not a positive integer). Point is where the Normal-state cursor is, on the character after point. Refuses,
changing nothing, outside a Lisp buffer and where OP has nothing to act on.`, ([op, n]) => {
  const b = cur(), name = op instanceof L.Sym ? op.name : '';
  if (!Object.prototype.hasOwnProperty.call(LISPY, name)) signal('wrong-type-argument', 'lispy--edit: no such edit', op);
  if (!Ed.isLisp(b) || b.minibuf) refuse('Not a Lisp buffer');
  const count = typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : 1;
  LISPY[name](b, count);
  b.pt = Math.min(Math.max(b.pt, 0), b.rope.length);
  return false;
});
/* ---------- paragraphs, centred view, bookmarks ---------- */
CMD('fill-paragraph', '*', '', 'Re-wrap the paragraph at point to fill-column (SPC y w).', () => {
  const b = cur(), t = b.rope, width = Number(L.get('fill-column')) || 70;
  let s = bol(t, b.pt), e = eol(t, b.pt);
  if (/^\s*$/.test(t.slice(s, e))) return false;
  while (s > 0) { const ps = bol(t, s - 1); if (/^\s*$/.test(t.slice(ps, s - 1))) break; s = ps; }
  while (e < t.length) { const ne = eol(t, e + 1); if (/^\s*$/.test(t.slice(e + 1, ne))) break; e = ne; }
  const para = t.slice(s, e);
  const indent = (para.match(/^[ \t]*/) || [''])[0];
  const prefix = (para.match(/^[ \t]*((?:;+|#+|\/\/+|>)\s?)/) || ['', ''])[1];
  const words = para.split('\n').map(l => l.replace(/^[ \t]*/, '').replace(prefix ? new RegExp('^' + prefix.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s?') : /$^/, '')).join(' ').split(/\s+/).filter(Boolean);
  const lines = []; let line = '';
  for (const w of words) {
    if (line && (indent + prefix + line + ' ' + w).length > width) { lines.push(indent + prefix + line); line = w; }
    else line = line ? line + ' ' + w : w;
  }
  if (line) lines.push(indent + prefix + line);
  const out = lines.join('\n');
  if (out !== para) { Ed.replaceText(b, s, e, out); b.pt = Math.min(b.pt, s + out.length); }
  return false;
});
L.defvar('centered-view-width', 100, 'Columns of text that centered-view-mode centres in the window (yath/centered-view-width).');
Ed.defineMinorMode({ name: 'centered-view-mode', pretty: 'Centered view', doc: 'Toggle centring this buffer’s text in a column of centered-view-width characters (SPC y c). The state is centered-view-enabled.',
  body: () => Ed.host.page.setVar('center-cols', String(Math.max(20, Number(L.get('centered-view-width')) || 100))) });
/* visual-line-mode is per buffer, as in Emacs: the buffer wraps whatever truncate-lines says, and j and k
   move by screen lines when evil-respect-visual-line-mode is on (init.scm binds them to the -visual-line motions). */
Ed.defineMinorMode({ name: 'visual-line-mode', lighter: ' Wrap', pretty: 'Visual-Line mode', doc: 'Toggle Visual Line mode in this buffer: long lines wrap and j and k move by screen lines (SPC y v). The state is visual-line-enabled.' });
const VERT = ['evil-next-line', 'evil-previous-line', 'evil-next-visual-line', 'evil-previous-visual-line'];
/* Move by screen rows using the rendered lines: the row below or above the cursor at the same x, kept
   as a goal across consecutive j and k. Rows that are not on screen fall back to buffer lines. */
D('evil--visual-line-move', 'COUNT', 'Move COUNT screen lines down (up if COUNT is negative) in a visual-line-mode buffer, keeping the x position; #f when this buffer is not in visual-line-mode.', ([n]) => {
  const b = cur(), w = E.sel, c = Number(n) || 0;
  if (!truthy(Ed.localValue(b, 'visual-line-enabled')) || !w || w.buffer !== b || !w.view) return false;
  const last = E.lastCommand instanceof L.Sym ? E.lastCommand.name : '';
  if (!VERT.includes(last)) E.goalX = null;
  const st = EC.stateOf(b), dir = c > 0 ? 1 : -1, t = b.rope;
  const rest = (k: number) => L.call('evil--line-move', [dir * (Math.abs(c) - k)]);
  for (let k = 0; k < Math.abs(c); k++) {
    Ed.render();
    const el = w.view.querySelector('.cur');
    if (!el) { rest(k); break; }
    const r = el.getBoundingClientRect(), lh = Ed.metrics(w).lh, vr = w.view.getBoundingClientRect();
    if (E.goalX === null || E.goalX === undefined) E.goalX = r.left + 1;
    const y = dir > 0 ? r.bottom + lh / 2 : r.top - lh / 2;
    if (y < vr.top || y > vr.bottom) { rest(k); break; }
    let q = Ed.posFromPoint(E.goalX, y, w);
    if (q === null) { rest(k); break; }
    const ls = bol(t, q), le = eol(t, q);
    if ((st === 'normal' || st === 'motion') && q >= le && le > ls) q = le - 1;
    if (q === b.pt) { rest(k); break; }
    b.pt = q;
  }
  L.set('evil-this-type', intern('exclusive'));
  return true;
});
Ed.defineMinorMode({ name: 'auto-fill-mode', lighter: ' Fill', pretty: 'Auto fill', doc: 'Toggle wrapping as you type past fill-column (SPC y a). The state is auto-fill-enabled.' });
const prevPost2 = H.postCommand;
H.postCommand = (def, b, failed) => {
  if (prevPost2) prevPost2(def, b, failed);
  if (failed || E.depth > 0 || !truthy(Ed.localValue(E.current, 'auto-fill-enabled'))) return;
  if (L.cmdSym(def) === intern('self-insert-command') && L.chr(L.get('last-command-event')) === ' ') {
    const buf = E.current, t = buf.rope, ls = bol(t, buf.pt);
    if (Ed.column(t, buf.pt) > (Number(L.get('fill-column')) || 70)) {
      let k = buf.pt - 1; while (k > ls && t.at(k) === ' ') k--;
      while (k > ls && t.at(k) !== ' ') k--;
      if (k > ls) { Ed.replaceText(buf, k, k + 1, '\n'); }
    }
  }
};
const BM = 'edwin:bookmarks';
function bookmarks(): Record<string, ExtrasBookmark> { try { return JSON.parse(Ed.host.storage.get(BM) || '{}'); } catch (e) { return E.bookmarks || {}; } }
function saveBookmarks(m: Record<string, ExtrasBookmark>) { E.bookmarks = m; try { Ed.host.storage.set(BM, JSON.stringify(m)); } catch (e) { /* in memory only */ } }
CMD('bookmark-set', async () => [await Ed.readMini('Bookmark name: ', '', () => Object.keys(bookmarks()), { kind: 'bookmark', def: cur().name })], 'name', 'Remember this place under NAME (SPC b m).', ([name]) => {
  const b = cur(), m = bookmarks(); m[name as string] = { buffer: b.name, file: b.file, pt: b.pt }; saveBookmarks(m); Ed.message(`Set bookmark ${name}`); return false;
});
CMD('bookmark-jump', async () => [await Ed.readMini('Jump to bookmark: ', '', () => Object.keys(bookmarks()), { kind: 'bookmark', require: true, annotate: n => { const x = bookmarks()[n]; return x ? `${x.file || x.buffer} L${x.pt}` : ''; } })], 'name', 'Go to the bookmark NAME (SPC RET).', ([name]) => {
  const x = bookmarks()[name as string]; if (!x) signal('user-error', `No bookmark named ${name}`);
  const finish = (b: SchemeValue) => {
    if (!(b instanceof Ed.Buffer)) return signal('user-error', `The buffer of bookmark ${name} is gone`);
    Ed.setWindowBuffer(b); b.pt = Math.min(x.pt, b.rope.length); pulse(b); return false;
  };
  const b = Ed.getBuffer(x.buffer) || (x.file ? Ed.callWithEditorIO(intern('find-file'), [x.file]) : null);
  return b instanceof Promise ? b.then(finish) : finish(b);
});
CMD('bookmark-delete', async () => [await Ed.readMini('Delete bookmark: ', '', () => Object.keys(bookmarks()), { kind: 'bookmark', require: true })], 'name', 'Forget the bookmark NAME.', ([name]) => { const m = bookmarks(); delete m[name as string]; saveBookmarks(m); return false; });

/* ---------- saving: before-save-hook (ws-butler, scm/prog.scm, is on it) ---------- */
{
  const save = L.toFn(intern('save-buffer'));
  CMD('save-buffer', save.interactive as ExtrasSpec, save.params!, save.doc!, args => {
    L.runHook('before-save-hook');
    return save(args);
  });
}

/* ---------- faces: colours and fonts are CSS variables ---------- */
D('set-face-color!', 'face color', 'Set the colour of FACE: bg fg dim cursor region kw fn st cm co pa or any CSS token name.', ([f, c]) => { Ed.host.page.setVar(f instanceof L.Sym ? f.name : str(f), str(c)); return false; });
D('set-font-size!', 'px', 'Set the text size in logical pixels.', ([n]) => {
  const f = E.frame, font = f?.backend?.fontScale;
  if (f && font) font.set(Number(n), f);
  else if (f?.backend?.tty) Ed.message('Text size is controlled by the terminal');
  else {
    for (const f of E.frames) for (const v of f.root?.querySelectorAll<HTMLElement>('.text') ?? []) v.style.fontSize = n + 'px';
    Ed.host.page.setVar('text-size', n + 'px');
    E.metricsGen++;
  }
  return false;
});
D('set-font-family!', 'family', 'Set the text font family.', ([f]) => { Ed.host.page.setVar('font-mono', str(f) + ', ' + 'ui-monospace, monospace'); E.metricsGen++; return false; });
D('theme-dark?', '', '#t when the selected frame shows the dark theme (Ed.display.themeOf).', () => Ed.display.themeOf(E.frame) === 'dark');
function setLigatures(on: boolean) {
  Ed.host.page.setVar('ligatures', on ? 'normal' : 'none');
  for (const f of E.frames) f._rkey = null;
  Ed.scheduleRender();
  return on;
}
D('set-ligatures!', 'enabled', 'Enable or disable font ligatures in graphical views. On by default.', ([on]) => setLigatures(truthy(on)));
CMD('toggle-ligatures', '', '', 'Toggle programming ligatures in graphical views.', () => {
  if (E.frame?.backend?.tty) { Ed.message('Ligatures are controlled by the terminal'); return false; }
  const on = setLigatures(Ed.host.page.getVar('ligatures') === 'none');
  Ed.message('Ligatures ' + (on ? 'on' : 'off'));
  return on;
});
})();
