/* Editing extras that need the display or the key queue: avy jumps, pulse after a jump,
   electric pairs and balanced brackets in Lisp, bookmarks, the save hook, face colours. */
(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks, EC = globalThis.EvilCore;
const { intern, signal, truthy, listOf, arr, NIL } = L;
/* D and CMD as this file uses them: a procedure takes the argument array. */
type ExtrasPrim = (args: SchemeValue[]) => SchemeValue | void | Promise<SchemeValue | void>;
/* The interactive spec CMD takes. */
type ExtrasSpec = Parameters<LispApi['CMD']>[1];
/* A bookmark as storage keeps it. */
type ExtrasBookmarks = NonNullable<EdState['bookmarks']>;
const { D, CMD }: {
  D: <F extends ExtrasPrim>(name: string, args: string, doc: string, fn: F) => F;
  CMD: <F extends ExtrasPrim>(name: string, spec: ExtrasSpec, args: string, doc: string, fn: F) => F;
} = L;
const cur = () => E.current;
const { bol, eol } = Ed;
const str = (x: SchemeValue): string => { if (typeof x !== 'string') signal('wrong-type-argument', 'expected a string, got', x); return x as string; };

/* Join only touching source intervals. In particular a visible heading LF is
   searchable, but cannot supply lookahead from the hidden line after it. */
const LABEL_SEGMENT_LIMIT = 16384;
function visibleRanges(w: EdWindow, lines: EdVisibleSpan[][], join: boolean) {
  const b = w.buffer, limit = b.restriction?.e ?? b.rope.length;
  const spans: EdVisibleSpan[] = [];
  for (const row of lines) for (const s of row) {
    const lf = join && s.eol && s.end < limit && b.rope.charCodeAt(s.end) === 10;
    Ed.appendVisibleSpan(spans, s.start, s.end + Number(lf), s.eol);
  }
  for (const s of spans) {
    // Drop partial clusters at clipped edges (including a restriction in the middle of one).
    if (EC.graphemeEdge(b, s.start, false, LABEL_SEGMENT_LIMIT) !== s.start)
      s.start = EC.graphemeEdge(b, s.start, true, LABEL_SEGMENT_LIMIT);
    s.end = EC.graphemeEdge(b, s.end, false, LABEL_SEGMENT_LIMIT);
  }
  return spans;
}

// Intersect the actual display spans with the current language projection.
// Invert monotone gap maps with indexed lookups, not a walk through hidden
// prefixes or a copy of the source. Never join across an invisible gap.
function projectVisibleRanges(b: EdBuffer, spans: EdVisibleSpan[], toDisplay: (p: number) => number | null) {
  const lo = b.restriction?.s ?? 0, hi = b.restriction?.e ?? b.rope.length;
  const first = toDisplay(lo), last = toDisplay(hi), out: EdVisibleSpan[] = [];
  if (first === null || last === null) return out;
  const locate = (p: number) => {
    let a = lo, z = hi;
    while (a < z) {
      const m = a + Math.floor((z - a) / 2), at = toDisplay(m);
      if (at === null) return null;
      if (at < p) a = m + 1; else z = m;
    }
    return a;
  };
  for (const { start, end, eol } of spans) {
    if (end < first || start > last) continue;
    const a = locate(start), z = locate(end);
    if (a === null || z === null) continue;
    const s = EC.graphemeEdge(b, a, false, LABEL_SEGMENT_LIMIT) === a ? a : EC.graphemeEdge(b, a, true, LABEL_SEGMENT_LIMIT);
    const e = EC.graphemeEdge(b, z, false, LABEL_SEGMENT_LIMIT);
    const visibleEnd = eol && toDisplay(e) === end;
    if (s < e || s === e && visibleEnd) out.push({ start: s, end: e, eol: visibleEnd });
  }
  return out;
}
D('window-visible-line-ranges', '[JOIN?]', 'Inclusive labelable start/end positions on each displayed logical line, in the current buffer or its active language projection. With JOIN?, return contiguous half-open search regions instead, including visible newline characters.', ([joined]) => {
  const b = cur(), w = E.sel!, join = truthy(joined), out: SchemeValue[] = [];
  const inline = Ed.inlineSource(b), list = Ed.listLanguageDisplay(b);
  if (w.buffer !== b && w.buffer !== (inline ?? list))
    return signal('user-error', 'The current buffer is not displayed in the selected window');
  const spans = visibleRanges(w, Ed.visibleTextRows(w), join);
  const rows = inline ? projectVisibleRanges(b, spans, p => Ed.excerptSourcePoint(b, p)) :
    list ? Ed.readListLanguage(list, (_, toDisplay) => projectVisibleRanges(b, spans, toDisplay)) ?? [] : spans;
  let line = 0;
  for (const s of rows) {
    if (s.start > s.end || s.start === s.end && (!s.eol || join)) continue;
    if (!join) {
      const n = Ed.lineNoB(b, s.start);
      if (line === n) continue;
      line = n;
    }
    const end = join || s.eol ? s.end : EC.graphemeEdge(b, s.end - 1, false, LABEL_SEGMENT_LIMIT);
    out.push(L.cons(s.start + 1, end + 1));
  }
  return listOf(out);
});

// Keep the familiar mixed one-/two-key labels on ordinary screens. Larger sets
// use the same prefix-free assignment a level deeper instead of losing targets.
function positionLabels(w: EdWindow, positions: SchemeValue[], alphabet: string) {
  const keys = [...new Set(alphabet)], k = keys.length, n = positions.length;
  if (!k || k < 2 && n > 1) return signal('user-error', 'At least two distinct label keys are needed');
  if (keys.some(key => Ed.display.charWidth(key.codePointAt(0)!) !== 1 || /[\p{C}\s]/u.test(key)))
    return signal('user-error', 'Labels need printable single-cell keys');
  let width = 1, capacity = k;
  while (capacity * k < n) { capacity *= k; width++; }
  const short = capacity - Math.ceil(Math.max(0, n - capacity) / Math.max(1, k - 1));
  const labels = new Map<number, string>(), { rope, restriction } = w.buffer;
  for (let i = 0; i < n; i++) {
    const p = positions[i];
    if (typeof p !== 'number' || !Number.isSafeInteger(p) || p <= (restriction?.s ?? 0) || p > (restriction?.e ?? rope.length) + 1)
      return signal('args-out-of-range', 'Expected an accessible buffer position', p);
    let value = i < short ? i : short * k + i - short, label = '';
    for (let j = width + Number(i >= short); j > 0; j--) {
      label = keys[value % k] + label; value = Math.floor(value / k);
    }
    labels.set(p - 1, label);
  }
  return labels;
}
Ed.blockingEditorPrimitive('read-position-label', 'POSITIONS ALPHABET',
  'Display prefix-free labels at one-based POSITIONS in the selected window; return the chosen position. ESC or C-g quits.',
  async ([positions, alphabet]) => {
    const w = E.sel!;
    if (cur() !== w.buffer) return signal('user-error', 'The current buffer is not displayed in the selected window');
    const labels = positionLabels(w, arr(positions), str(alphabet));
    if (!labels.size) return signal('user-error', 'No positions to label');
    const origin = Ed.captureKeyOrigin(), rows = Ed.visibleTextRows(w);
    const visible = visibleRanges(w, rows, true);
    for (const pos of labels.keys()) {
      let a = 0, z = visible.length;
      while (a < z) { const i = (a + z) >>> 1; if (visible[i].start <= pos) a = i + 1; else z = i; }
      const s = visible[a - 1];
      if (!s || pos >= s.end && !(pos === s.end && s.eol && pos === (w.buffer.restriction?.e ?? w.buffer.rope.length)) ||
          EC.graphemeEdge(w.buffer, pos, false, LABEL_SEGMENT_LIMIT) !== pos)
        return signal('user-error', 'Position does not label a visible grapheme', pos + 1);
    }
    const fold = w.buffer._foldVer, start = w.start, hs = w._hs, left = w.view?.scrollLeft, top = w.view?.scrollTop;
    const backend = E.frame?.backend, size = backend?.size(), cols = size?.cols, height = size?.rows;
    const width = w.view?.clientWidth, viewHeight = w.view?.clientHeight, metrics = E.metricsGen;
    let stale = false;
    const input = () => {
      if (stale || !origin() || w.buffer._foldVer !== fold || w.start !== start || w._hs !== hs ||
          w.view?.scrollLeft !== left || w.view?.scrollTop !== top || w.view?.clientWidth !== width ||
          w.view?.clientHeight !== viewHeight || E.metricsGen !== metrics) return false;
      const now = backend?.size();
      return now?.rows === height && now?.cols === cols;
    };
    // Redisplay can detect a change inside nextKey, just before it installs its waiter.
    const invalidate = () => { if (!stale) { stale = true; queueMicrotask(Ed.wakeInput); } };
    const watch = w.onVisibleRows;
    w.onVisibleRows = drawn => {
      watch?.(drawn);
      if (!stale && (!input() || drawn.length !== rows.length || drawn.some((row, i) =>
        row.length !== rows[i].length || row.some((s, j) => {
          const r = rows[i][j]; return s.start !== r.start || s.end !== r.end || s.eol !== r.eol;
        })))) invalidate();
    };
    w.view?.addEventListener('scroll', invalidate);
    // The reader owns C-g even on a cooperative command thread.
    const owner = E.frame || E.implicit, saved = owner.prompt;
    owner.prompt = '';
    E.avy = { win: w, labels };
    let typed = '';
    try {
      while (labels.size > 1) {
        const k = await Ed.nextKey({ input });
        if (k === 'ESC' || k === 'C-g') Ed.quietQuit();
        const ch = Ed.keyChar(k);
        if (!ch) continue;
        typed += ch;
        for (const [pos, label] of labels) {
          if (label.startsWith(ch)) labels.set(pos, label.slice(ch.length));
          else labels.delete(pos);
        }
        if (!labels.size) return signal('user-error', 'No match for ' + typed);
      }
      return labels.keys().next().value! + 1;
    } finally {
      w.view?.removeEventListener('scroll', invalidate);
      w.onVisibleRows = watch; E.avy = null; owner.prompt = saved;
    }
  });
function pulse(b: EdBuffer) { E.pulse = { b, ls: Ed.lineStartB(b, Ed.lineNoB(b, b.pt)), t: Date.now() }; setTimeout(() => { if (E.pulse && Date.now() - E.pulse.t >= 350) { E.pulse = null; Ed.render(); } }, 400); }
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
    if (ch === '\\' && lispBrackets(b) && EC.stateOf(b) !== 'replace' && !Ed.inCommentAt(b.rope, Ed.lexOf(b)!, b.pt))
      args.push(true); // Read the escape only if the typed handler declines.
    return args;
  };
  function checkTypedBalance(b: EdBuffer, draft: EdBuffer, edits: EdCursorPatch[]) {
    const first = edits[0], last = edits[edits.length - 1], end = last.pos + last.del;
    const cls = Ed.lexOf(b)!, dialect = dia(b), span = Ed.balanceSpan(b.rope, cls, first.pos, end, dialect);
    if (span && !Ed.keepsBalance(b.rope, cls, span, first.pos, end,
        draft.rope.slice(first.target, last.target + last.ins.length), dialect)) unbalanced();
  }
  function insertNormally(n: SchemeValue, esc?: SchemeValue) {
    const b = cur(), ch = L.chr(L.get('last-command-event'));
    const st = EC.stateOf(b);
    const count = Math.max(1, L.absent(n) ? 1 : n as number);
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
  }
  CMD('self-insert-command', spec, sic.params!, sic.doc!, ([n, esc]) => {
    const b = cur(), ch = L.chr(L.get('last-command-event'));
    if (ch && EC.stateOf(b) !== 'replace' && Ed.dispatchTypedHandler(ch, L.absent(n) ? 1 : Math.max(0, L.S.int(n)),
        lispBrackets(b) ? checkTypedBalance : undefined)) return false;
    if (esc !== true) return esc === false ? false : insertNormally(n, esc);
    return Ed.nextKey().then(k => {
      const c = Ed.keyChar(k);
      if (c === null) { Ed.unreadKeys([k], E.lastKeyReal); return false; }
      return insertNormally(n, L.mkchar(c));
    });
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
      const start = typeof d === 'number' ? p : d[0] - Number(Ed.splitsEditingUnit(t, d[0]));
      const end = typeof d === 'number' ? p : d[1] + Number(Ed.splitsEditingUnit(t, d[1]));
      const span = Ed.balanceSpan(t, cls, start, end, dia(b));
      if (!span) { if (k === 0) return false; L.call('delete-char', [forward ? 1 : -1]); continue; }
      if (typeof d === 'number') { b.pt = d; break; }
      balancedEdit(b, span, start, end, '', start);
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

/* ---------- bounded Lisp syntax facts ----------
   The lexer distinguishes brackets from strings, comments and character literals. */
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
function bracketStart(t: EdText, start: number, o: number) {
  for (let k = o - 1; k >= start; k--) if (t.charAt(k) === '#') return k;
  return o;
}
const scanFail = (): never => signal('scan-error');
/* Start of the whitespace and comments before P. An escaped blank is part of a datum. */
function triviaBefore(t: EdText, cls: ArrayLike<number>, p: number, lo: number) {
  for (;;) {
    while (p > lo) {
      const c = t.charCodeAt(p - 1);
      if ((c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12) || Ed.escapingAt(t, cls, p - 2)) break;
      p--;
    }
    if (p === lo || cls[p - 1] !== LC.CMT) return p;
    do { p--; } while (p > lo && cls[p - 1] === LC.CMT);
  }
}
/* The expression the cursor at P is on, as [START, END], START before its quote prefixes: the string around it, the
   list whose bracket it is on, the atom or character literal it is in, or on a blank or a comment the next
   expression in the same list; null when there is none. */
function sexpAt(t: EdText, cls: ArrayLike<number>, p: number, lo: number, hi: number): [number, number] | null {
  if (p >= hi) return null;
  if (p > 0 && Ed.escapingAt(t, cls, p - 1)) p--;
  if (p < lo) return null;
  const s = Ed.stringAt(t, cls, p);
  if (s) {
    const start = prefixStart(cls, s[0]);
    return start >= lo && s[1] <= hi ? [start, s[1]] : null;
  }
  if (closeAt(t, cls, p)) {
    const start = Ed.backwardSexp(t, cls, p + 1, lo, hi);
    return start === null ? scanFail() : [start, p + 1];
  }
  const end = Ed.forwardSexp(t, cls, p, hi, lo);
  if (end === null) return openAt(t, cls, p) ? scanFail() : null;
  const start = Ed.backwardSexp(t, cls, end, lo, hi);
  return start === null ? null : [start, end];
}
D('lisp-syntax-facts', 'KIND POSITION', `Read cached Lisp syntax at POSITION, without moving point.
datum returns #(START END) for the expression on the character, or the next datum on whitespace or a comment.
bracket-list describes the list whose bracket is on the character; enclosing-list describes the list around
POSITION. A list is #(START DISPATCH OPEN END): START includes all reader prefixes, DISPATCH includes only the
bracket's own # prefix, OPEN is the opening bracket, and END follows the closing bracket.
string returns #(START END CLOSED?) for the string on the character, without its reader prefixes. in-comment
tests whether POSITION is inside a comment, and escaped-character whether the character is escaped.
trivia-start returns the start of the unescaped blanks and comments immediately before POSITION, bounded by
the accessible region. Otherwise return #f when no such fact is accessible.`,
([kind, position]) => {
  const b = cur();
  if (!Ed.isLisp(b) || b.minibuf) return signal('user-error', 'Not a Lisp buffer');
  const t = b.rope, lo = b.restriction?.s ?? 0, hi = b.restriction?.e ?? t.length;
  if (typeof position !== 'number' || !Number.isInteger(position) || position <= lo || position > hi + 1)
    return signal('args-out-of-range', position);
  const p = position - 1, cls = Ed.lexOf(b)!;
  let o: number | null, end: number | null = null;
  switch (kind instanceof L.Sym ? kind.name : '') {
    case 'datum': {
      const span = sexpAt(t, cls, p, lo, hi);
      return span ? [span[0] + 1, span[1] + 1] : false;
    }
    case 'string': {
      const span = p < hi && Ed.stringAt(t, cls, p);
      return span && span[0] >= lo && span[1] <= hi ? [span[0] + 1, span[1] + 1, span[2]] : false;
    }
    case 'in-comment': return p > lo && Ed.inCommentAt(t, cls, p);
    case 'escaped-character': return p < hi && Ed.escapingAt(t, cls, p - 1);
    case 'trivia-start': return triviaBefore(t, cls, p, lo) + 1;
    case 'bracket-list': {
      if (p >= hi) return false;
      if (openAt(t, cls, p)) o = p;
      else if (closeAt(t, cls, p)) {
        o = Ed.backwardSexp(t, cls, p + 1, lo, hi);
        if (o === null) return scanFail();
        while (cls[o] === LC.QUO) o++;
        end = p + 1;
      } else return false;
      break;
    }
    case 'enclosing-list': o = Ed.upList(t, cls, p, lo); break;
    default: return signal('wrong-type-argument', 'Unknown Lisp syntax fact', kind);
  }
  if (o === null) return false;
  const start = prefixStart(cls, o);
  if (start < lo) return false;
  end ??= Ed.forwardSexp(t, cls, o, hi, lo);
  if (end === null) return scanFail();
  return [start + 1, bracketStart(t, start, o) + 1, o + 1, end + 1];
});
/* ---------- centred view and bookmarks ---------- */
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
const BM = 'edwin:bookmarks';
function bookmarks(): ExtrasBookmarks { try { return JSON.parse(Ed.host.storage.get(BM) || '{}'); } catch (e) { return E.bookmarks || {}; } }
function saveBookmarks(m: ExtrasBookmarks) { E.bookmarks = m; try { Ed.host.storage.set(BM, JSON.stringify(m)); } catch (e) { /* in memory only */ } }
const bookmarkRow = (x: ExtrasBookmarks[string]): SchemeValue[] => 'excerpt' in x
  ? [intern('excerpt'), x.excerpt] : [x.buffer, x.file ?? false, x.pt + 1];
D('bookmark-records', '[NAME]', 'Persistent bookmarks as a table of names to #(BUFFER FILE-OR-#F POSITION) or #(excerpt LABEL). Positions are one-based. With NAME, return its record or #f.', ([name]) => {
  const saved = bookmarks();
  if (!L.absent(name)) {
    const key = str(name);
    return Object.hasOwn(saved, key) ? bookmarkRow(saved[key]) : false;
  }
  const rows = new Map<SchemeValue, SchemeValue>();
  for (const [key, x] of Object.entries(saved)) rows.set(key, bookmarkRow(x));
  return rows;
});
D('store-bookmark!', 'NAME RECORD', 'Persist a bookmark record from bookmark-records, or delete NAME if RECORD is #f.', ([name, record]) => {
  const key = str(name), table: ExtrasBookmarks = Object.assign(Object.create(null), bookmarks());
  if (record === false) delete table[key];
  else {
    if (!Array.isArray(record)) return signal('wrong-type-argument', 'Expected a bookmark record', record);
    if (record[0] === intern('excerpt') && record.length === 2) table[key] = { excerpt: str(record[1]) };
    else {
      const [buffer, file, point] = record;
      table[key] = { buffer: str(buffer), file: file === false ? null : str(file), pt: L.S.int(point, 'store-bookmark!') - 1 };
    }
  }
  saveBookmarks(table);
  return false;
});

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
})();
