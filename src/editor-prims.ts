/* Lmacs primitives: the editor as seen from Lisp, plus the built-in commands and startup. */
interface EdApi {
  pushKill(text: string, buffer?: EdBuffer): void;
  splitsEditingUnit(t: EdText, pos: number): boolean;
  emacsSearchSource(source: string): string;
}

(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E;
const { intern, NIL, signal, pr, arr, listOf, truthy, Sym } = L;
const bool = (b: unknown) => !!b, T = true;
const host = Ed.host;

const cur = () => E.current;
const num = (x: SchemeValue): number => {
  if (x instanceof Ed.Marker) { if (x.pos === null) signal('error', 'Marker does not point anywhere'); return x.pos! + 1; }
  if (typeof x !== 'number') signal('wrong-type-argument', 'expected an integer, got', x); return Math.trunc(x as number);
};
const positionNumber = (x: SchemeValue) => x instanceof Ed.Marker ? num(x) : L.S.int(x);
const str = (x: SchemeValue): string => { if (typeof x !== 'string') signal('wrong-type-argument', 'expected a string, got', x); return x as string; };
const optNum = (x: SchemeValue, d: number) => L.absent(x) ? d : num(x);
const clampPos = Ed.clampPoint;
function pos(b: EdBuffer, x: SchemeValue, number = num) {
  if (x instanceof Ed.Marker && x.buffer !== b) signal('args-out-of-range', 'Marker belongs to another buffer', x);
  const p = number(x) - 1;
  if (p !== clampPos(b, p)) signal('args-out-of-range', x);
  return p;
}
function region(b: EdBuffer, s: SchemeValue, e: SchemeValue, number = num) { const a = pos(b, s, number), z = pos(b, e, number); return a <= z ? [a, z] : [z, a]; }
function orderedPositions(b: EdBuffer, s: SchemeValue, e: SchemeValue): [number, number] {
  const a = pos(b, s, positionNumber), z = pos(b, e, positionNumber);
  if (a > z) signal('args-out-of-range', 'Expected ordered endpoints', s, e);
  return [a, z];
}

/* D: plain function.  CMD: interactive command (spec is a string, a JS async function, or '' for none). */
/* D and CMD as this file uses them: a procedure takes the argument array. */
type PrimsFn = (args: SchemeValue[]) => SchemeValue | void | Promise<unknown>;
type PrimsSpec = Parameters<LispApi['CMD']>[1];
const { D, CMD, alias }: {
  D: <F extends PrimsFn>(name: string, args: string, doc: string, fn: F) => F;
  CMD: <F extends PrimsFn>(name: string, spec: PrimsSpec, args: string, doc: string, fn: F) => F;
  alias: LispApi['alias'];
} = L;
// Cover argument and range validation, not just the splice itself. Read-only
// queries that signal an error don't invalidate an otherwise valid draft.
type SyncEdit = (args: SchemeValue[]) => SchemeValue | void;
const checkedEdit = (f: SyncEdit): SyncEdit => args => {
  try { return f(args); }
  catch (e) { Ed.failedTextWrite(cur()); throw e; }
};
const defEdit = (name: string, args: string, doc: string, f: SyncEdit) => D(name, args, doc, checkedEdit(f));
const cmdEdit = (name: string, spec: string, args: string, doc: string, f: SyncEdit) => CMD(name, spec, args, doc, checkedEdit(f));
defEdit('call-with-checked-text-write', 'THUNK', 'Abort an enclosing mapped edit if synchronous THUNK signals an error.', ([fn]) =>
  L.callProc(L.toFn(fn), []));
const getter = L.magic;

/* ---------- variables that reflect editor state ---------- */
getter('kill-ring', () => listOf(Ed.yankState().killRing.slice()), v => { Ed.yankState().killRing = arr(v).filter((s): s is string => typeof s === 'string'); });
getter('this-command', () => E.thisCommand, v => { E.thisCommand = v; });
getter('last-command', () => E.lastCommand, v => { E.lastCommand = v; });
getter('current-prefix-arg', () => E.prefixArg ?? false, null, 'The raw prefix argument of this command.');
getter('deactivate-mark', () => bool(!E.keepMark), v => { E.keepMark = !truthy(v); });
L.defvar('post-command-hook', NIL, 'Procedures called after each command.');
L.set('inhibit-read-only', new L.S.Param(false, null, 'inhibit-read-only')); L.S.gdoc.set('inhibit-read-only', 'Parameter: non-#f lets read-only buffers be changed. (parameterize ((inhibit-read-only #t)) ...)');

/* ---------- commands, hooks and signals as seen from Scheme ---------- */
D('set-interactive!', 'name spec', 'Make the procedure named NAME a command. SPEC is a spec string, "" for no arguments, or a thunk returning the spec or the argument list.', ([n, spec]) => {
  const f = L.toFn(n); f.interactive = spec === '' || spec === false ? '' : spec; return n;
});
D('interactive-spec', 'command', 'The interactive spec of COMMAND, or #f.', ([c]) => { const f = L.fnOrNull(c); return f && f.interactive !== undefined ? f.interactive : false; });
/* (define-command ... (:where 'server) ...) records where a command runs (R4.27); the default is the frame (R4.30). */
D('set-command-where!', 'name where', 'Record that the command NAME runs WHERE: server, frame or both.', ([n, w]) => {
  const f = L.toFn(n); const s = w instanceof Sym ? w.name : String(w);
  if (s !== 'server' && s !== 'frame' && s !== 'both') signal('error', 'set-command-where!: where is server, frame or both', w);
  f.where = s; return n;
});
D('command-where', 'name', 'Where the command NAME runs: server, frame or both.', ([n]) => { const f = L.fnOrNull(n); return intern(f && f.where ? f.where : 'frame'); });
D('command?', 'x', '#t if X names or is a command.', ([x]) => L.isCommand(x));
D('%add-hook', 'hook f append', 'Add F to the hook variable named HOOK.', ([h, f, ap]) => { L.addHook(h instanceof Sym ? h.name : str(h), f, truthy(ap)); return false; });
D('%remove-hook', 'hook f', 'Remove F from the hook variable named HOOK.', ([h, f]) => { L.removeHook(h instanceof Sym ? h.name : str(h), f); return false; });
D('%run-hook', 'hook . args', 'Call every procedure in HOOK with ARGS.', ([h, ...a]) => { L.runHook(h instanceof Sym ? h.name : str(h), ...a); return false; });
D('signal', 'kind . data', 'Signal an error of KIND, a symbol such as end-of-buffer or user-error.', ([k, ...d]) => signal(k instanceof Sym ? k.name : str(k), ...d));
D('prefix-numeric-value', 'raw', 'Numeric value of a raw prefix argument.', ([p]) => Ed.prefixNumeric(p));
D('alias!', 'new old', 'Make NEW name the same procedure as OLD.', ([a, b]) => { L.alias((a as SchemeSym).name, (b as SchemeSym).name); return a; });

/* ---------- position and motion ---------- */
D('point', '', 'Current position of point (1-based).', () => cur().pt + 1);
D('point-min', '', 'Minimum accessible position in the buffer.', () => (cur().restriction?.s ?? 0) + 1);
D('point-max', '', 'Maximum accessible position in the buffer.', () => (cur().restriction?.e ?? cur().rope.length) + 1);
CMD('narrow-to-region', 'r', 'START END', 'Restrict editing and display to the accessible region between START and END.', ([s, e]) => {
  const b = cur(), [a, z] = region(b, s, e, positionNumber); Ed.restrictBuffer(b, a, z); return false;
});
CMD('widen', '', '', 'Make the entire buffer accessible again.', () => { Ed.restrictBuffer(cur()); return false; });
D('buffer-size', '&optional BUFFER WHOLE', 'Number of accessible characters in BUFFER, or its full size if WHOLE is non-#f.', ([bb, whole]) => {
  const b = Ed.toBuffer(bb); return b.restriction && !truthy(whole) ? b.restriction.e - b.restriction.s : b.rope.length;
});
D('goto-char', 'POSITION', 'Set point to POSITION, clamped to the buffer.', ([p]) => { const b = cur(); b.pt = clampPos(b, num(p) - 1); return p; });
D('char-after', '&optional POS', 'Character at POS (default point), or nil at the end.', ([p]) => { const b = cur(); const k = L.absent(p) ? b.pt : num(p) - 1; return k >= (b.restriction?.s ?? 0) && k < (b.restriction?.e ?? b.rope.length) ? L.mkchar(b.rope.codePointAt(k)!) : false; });
D('char-before', '&optional POS', 'Character before POS (default point), or nil at the start.', ([p]) => { const b = cur(); const k = (L.absent(p) ? b.pt : num(p) - 1) - 1; return k >= (b.restriction?.s ?? 0) && k < (b.restriction?.e ?? b.rope.length) ? L.mkchar(b.rope.codePointAt(k)!) : false; });
D('following-char', '', 'Character after point, or #f.', () => { const b = cur(); return b.pt < (b.restriction?.e ?? b.rope.length) ? L.mkchar(b.rope.codePointAt(b.pt)!) : false; });
D('preceding-char', '', 'Character before point, or #f.', () => { const b = cur(); return b.pt > (b.restriction?.s ?? 0) ? L.mkchar(b.rope.codePointAt(b.pt - 1)!) : false; });
D('bobp', '', 'Non-nil at the beginning of the buffer.', () => bool(cur().pt === (cur().restriction?.s ?? 0)));
D('eobp', '', 'Non-nil at the end of the buffer.', () => bool(cur().pt === (cur().restriction?.e ?? cur().rope.length)));
D('bolp', '', 'Non-nil at the beginning of a line.', () => { const b = cur(); return bool(b.pt === 0 || b.rope.at(b.pt - 1) === '\n'); });
D('eolp', '', 'Non-nil at the end of a line.', () => { const b = cur(); return bool(b.pt === b.rope.length || b.rope.at(b.pt) === '\n'); });
D('line-beginning-position', '&optional N', 'Position of the start of the line (N-1 lines away).', ([n]) => { const b = cur(), save = b.pt; forwardLine(b, optNum(n, 1) - 1); const r = Ed.bol(b.rope, b.pt) + 1; b.pt = save; return r; });
D('line-end-position', '&optional N', 'Position of the end of the line (N-1 lines away).', ([n]) => { const b = cur(), save = b.pt; forwardLine(b, optNum(n, 1) - 1); const r = Ed.eol(b.rope, b.pt) + 1; b.pt = save; return r; });
alias('pos-bol', 'line-beginning-position'); alias('pos-eol', 'line-end-position');
D('line-number-at-pos', '&optional POS ABSOLUTE?', 'Line number of POS. ABSOLUTE? permits positions outside the restriction.', ([p, absolute]) => {
  const b = cur(), at = L.absent(p) ? b.pt : truthy(absolute) ? num(p) - 1 : pos(b, p);
  if (at < 0 || at > b.rope.length) return signal('args-out-of-range', p);
  return Ed.lineNo(b.rope, at);
});
D('count-lines', 'START END', 'Number of lines between START and END.', ([s, e]) => {
  const b = cur(), [a, z] = region(b, s, e); if (a === z) return 0;
  let n = 0; for (let k = a; k < z; k++) if (b.rope.at(k) === '\n') n++;
  return b.rope.at(z - 1) === '\n' ? n : n + 1;
});
D('current-column', '', 'Horizontal position of point (tabs count to the next multiple of 8).', () => Ed.column(cur().rope, cur().pt));
D('current-indentation', '', 'Column of the first non-blank character on this line.', () => { const b = cur(); let k = Ed.bol(b.rope, b.pt); while (b.rope.at(k) === ' ' || b.rope.at(k) === '\t') k++; return Ed.column(b.rope, k); });
D('move-to-column', 'COLUMN', 'Move point to COLUMN on the current line, or to its end.', ([c]) => { const b = cur(); b.pt = moveToCol(b, num(c)); return Ed.column(b.rope, b.pt); });
function moveToCol(b: EdBuffer, col: number) {
  const t = b.rope, start = Ed.bol(t, b.pt);
  return Number.isNaN(col) ? start : Ed.posAtColumn(t, start, col);
}
function forwardLine(b: EdBuffer, n: number) {
  const t = b.rope; let p = b.pt, short = 0;
  if (n > 0) { for (let k = 0; k < n; k++) { const e = t.indexOf('\n', p); if (e < 0) { p = t.length; short = n - k; break; } p = e + 1; } }
  else { p = Ed.bol(t, p); for (let k = 0; k < -n; k++) { if (p === 0) { short = -n - k; break; } p = Ed.bol(t, p - 1); } }
  b.pt = clampPos(b, p); return n > 0 && short && p === t.length && t.at(t.length - 1) !== '\n' ? short : (n > 0 ? short : -short);
}
CMD('forward-line', '^p', '&optional N', 'Move to the start of the Nth next line. Return the count of lines not moved.', ([n]) => forwardLine(cur(), optNum(n, 1)));
D('recenter-point', 'ALIGNMENT', 'Display the line at point at the top, center or bottom of the window.', ([alignment]) => {
  const where = alignment instanceof Sym ? alignment.name : '';
  if (where !== 'top' && where !== 'center' && where !== 'bottom') return signal('wrong-type-argument', 'expected top, center or bottom', alignment);
  E.recenter = where;
  return false;
});

/* A revision-pinned text row, independent of cursor paint and overlay rows. */
const ROW_WORK = 4096, ROW_SEGMENT = 8192, DENSE_ROW_LIMIT = 131072;
const physical = intern('physical'), visible = intern('visible'), screen = intern('screen'), edgeOnly = intern('edge');
const integer = (x: SchemeValue) => typeof x === 'number' && Number.isSafeInteger(x) ? x : signal('args-out-of-range', x);
const rowColumn = (x: SchemeValue) => typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : signal('args-out-of-range', x);
function rowTarget(target: SchemeValue) {
  if (!Ed.isBufferEditTarget(target) || !target.live()) return signal('user-error', 'The text row target changed');
  return target;
}
function rowBounds(b: EdBuffer, occurrence = true) {
  const q = b.restriction, t = b.rope;
  const item = occurrence && b.excerptList && Ed.listOccurrence(b);
  if (occurrence && b.excerptList && !item) return signal('user-error', 'No active source occurrence at point');
  return [Math.max(q?.s ?? 0, item ? item.base + item.lo - item.start : 0),
    Math.min(q?.e ?? t.length, item ? item.base + item.hi - item.start : t.length)] as const;
}
function rowGap(b: EdBuffer, value: SchemeValue, lo: number, hi: number) {
  const p = value instanceof Ed.Marker ? value.buffer === b ? value.pos : null : integer(value) - 1;
  if (p === null || !Number.isSafeInteger(p) || p < lo || p > hi) return signal('args-out-of-range', value);
  return p;
}
function wholeGap(b: EdBuffer, p: number) {
  if (globalThis.EvilCore.graphemeEdge(b, p, false, ROW_SEGMENT) !== p) return signal('user-error', 'The text row range splits a grapheme');
  return p;
}
Ed.wholeGap = wholeGap;
function lowerIndex(values: readonly number[], p: number) {
  let a = 0, z = values.length;
  while (a < z) { const m = (a + z) >>> 1; if (values[m] <= p) a = m + 1; else z = m; }
  return a - 1;
}

function fieldRun(b: EdBuffer, p: number, lo: number, hi: number): [number, number, SchemeValue] {
  const spans = b.textProperties?.get('field');
  if (!spans?.length) return [lo, hi, false];
  let a = 0, z = spans.length;
  while (a < z) { const m = (a + z) >>> 1; if (spans[m].e <= p) a = m + 1; else z = m; }
  const next = spans[a];
  return next && next.s <= p ? [Math.max(lo, next.s), Math.min(hi, next.e), next.value] :
    [Math.max(lo, spans[a - 1]?.e ?? lo), Math.min(hi, next?.s ?? hi), false];
}
D('buffer-field-span', 'TARGET POSITION AFFINITY', 'Return #(BEG END FIELD) on the left or right of a pinned gap, clipped to narrowing and the active occurrence. O(log field runs), plus log projection lookups for a fence.', ([pin, position, side]) => {
  const b = rowTarget(pin).buffer, [lo, hi] = rowBounds(b), p = rowGap(b, position, lo, hi);
  if (side !== intern('left') && side !== intern('right')) return signal('wrong-type-argument', 'Expected left or right affinity', side);
  if (lo === hi || p === lo && side === intern('left') || p === hi && side === intern('right')) return [p + 1, p + 1, false];
  const at = p - Number(side === intern('left'));
  let [s, e, value] = fieldRun(b, at, lo, hi);
  const item = b.excerptList && Ed.listOccurrence(b);
  if (value === false && item) {
    const offset = item.start - item.base;
    [s, e, value] = fieldRun(item.source, at + offset, s + offset, e + offset);
    s -= offset; e -= offset;
  } else if (value === false && b.excerpt?.source) {
    const source = b.excerpt.source, mapped = Ed.excerptSourcePoint(b, at);
    if (mapped !== null) {
      const [first, last, field] = fieldRun(source, mapped, 0, source.rope.length);
      const invert = (gap: number) => {
        let a = s, z = e;
        while (a < z) { const m = (a + z) >>> 1; if (Ed.excerptSourcePoint(b, m)! < gap) a = m + 1; else z = m; }
        return a;
      };
      const start = invert(first), end = invert(last);
      s = start; e = end; value = field;
    }
  }
  return [s + 1, e + 1, value];
});

type RowWork = { remaining: number; until: number };
function spend(work: RowWork) {
  return work.remaining-- > 0 && ((work.remaining & 63) !== 63 || performance.now() < work.until);
}
class CellRows {
  private readonly dense: boolean;
  private readonly points: number[];
  private readonly columns = [0];
  private readonly spaces: number[] = [];
  private readonly rows = [0];
  private complete = false;
  private readonly b: EdBuffer;
  readonly start: number;
  readonly end: number;
  private readonly width: number;
  private readonly endCaret: boolean;
  constructor(b: EdBuffer, start: number, end: number, width: number, endCaret: boolean) {
    this.b = b; this.start = start; this.end = end; this.width = width; this.endCaret = endCaret;
    this.points = [start];
    this.dense = end - start <= DENSE_ROW_LIMIT &&
      !(width ? /[^!-~]/ : /[^ -~]/).test(b.rope.slice(start, end));
  }
  /* Only index enough of the line to answer this query. Screen queries need
     its prefix through the requested row and one successor, not its tail. */
  cover(work: RowWork, p: number, ahead: number, column = 0) {
    if (this.dense || this.complete) return true;
    const t = this.b.rope, points = this.points, cols = this.columns;
    let at = points.at(-1)!;
    while (true) {
      const index = points.length - 1;
      if (!this.width) {
        if (at >= this.end || at >= p && cols[index] >= column) return true;
      } else {
        const row = this.rows.at(-1)!;
        const edge = cols[index] - cols[row];
        if (edge > this.width && index - row > 1 || at === this.end && this.endCaret && index > row && edge >= this.width) {
          const overflow = edge > this.width && index - row > 1 ? index - 1 : index;
          const space = this.spaces[lowerIndex(this.spaces, overflow - 1)] ?? -1;
          this.rows.push(Ed.display.wrapBreak(row, overflow, space));
          continue;
        }
        if (at >= this.end) { this.complete = true; return true; }
        if (at >= p && this.count > this.rowAt(p) + ahead + 1) return true;
      }
      if (!spend(work)) return false;
      const cp = t.charCodeAt(at), col = cols[index];
      // Printable ASCII is a single grapheme unless the next code unit
      // could extend it. Do not segment the rest of a long physical line.
      const following = t.charCodeAt(at + 1);
      const next = cp >= 32 && cp <= 126 && (at + 1 === this.end || following < 128) ?
        at + 1 : globalThis.EvilCore.graphemeEdge(this.b, at, true, ROW_SEGMENT);
      const width = cp === 9 ? 8 - col % 8 : cp < 32 || cp === 127 ? 2 :
        cp < 127 && next === at + 1 ? 1 : Math.max(1, Ed.display?.strWidth(t.slice(at, next)) ?? 1);
      if ((cp === 32 || cp === 9) && width === 1 && next === at + 1) this.spaces.push(index);
      points.push(at = next); cols.push(col + width);
    }
  }
  get count() {
    return this.dense && this.width ? Math.max(1, Math.ceil((this.end - this.start + Number(this.endCaret)) / this.width)) :
      this.rows.length;
  }
  rowAt(p: number) {
    return this.dense ? this.width ? Math.min(this.count - 1, Math.floor((p - this.start) / this.width)) : 0 :
      lowerIndex(this.rows, lowerIndex(this.points, p));
  }
  startOf(row: number) {
    return this.dense ? this.start + row * this.width : this.points[this.rows[row]];
  }
  endOf(row: number) { return row + 1 < this.count ? this.startOf(row + 1) : this.end; }
  column(row: number, p: number) {
    return this.dense ? p - this.startOf(row) : this.columns[lowerIndex(this.points, p)] - this.columns[this.rows[row]];
  }
  atColumn(row: number, col: number) {
    const begin = this.startOf(row), end = this.endOf(row);
    const exclusive = row + 1 < this.count;
    const at = this.dense ? begin + Math.floor(col) : this.points[lowerIndex(this.columns, this.columns[this.rows[row]] + col)];
    if (at < end || !exclusive) return Math.min(end, at);
    return this.dense ? Math.max(begin, end - 1) : this.points[Math.max(this.rows[row], this.rows[row + 1] - 1)];
  }
}
const rowIndexes = new WeakMap<EdBuffer, { ver: number; rope: EdBuffer['rope']; rows: Map<string, CellRows> }>();
function cellRows(b: EdBuffer, start: number, end: number, width: number, endCaret = false) {
  let cached = rowIndexes.get(b);
  if (!cached || cached.ver !== b.ver || cached.rope !== b.rope)
    rowIndexes.set(b, cached = { ver: b.ver, rope: b.rope, rows: new Map() });
  const key = `${start}:${end}:${width}:${+endCaret}`, hit = cached.rows.get(key);
  if (hit) return hit;
  if (cached.rows.size === 24) cached.rows.delete(cached.rows.keys().next().value!);
  const rows = new CellRows(b, start, end, width, endCaret);
  cached.rows.set(key, rows);
  return rows;
}
class TextRowCursor {
  readonly fold;
  readonly metrics = E.metricsGen;
  readonly size = E.sizeGen;
  readonly win = E.sel;
  readonly point;
  readonly width;
  readonly lo;
  readonly hi;
  readonly first;
  readonly last;
  readonly target: EdBufferEditTarget;
  readonly origin: number;
  readonly offset: number;
  readonly kind: SchemeSym;
  readonly goal: number | false | SchemeSym;
  private readonly display: EdBuffer;
  private readonly project: ((p: number) => number) | null;
  private readonly displayOrigin: number;
  private readonly displayPoint: number;
  private readonly logicalLo: number;
  private readonly logicalHi: number;
  private readonly physicalLines: boolean;
  private line;
  private index: number | null = null;
  private column: number | null = null;
  private left: number;
  private result: SchemeValue[] | undefined;
  constructor(target: EdBufferEditTarget, origin: number, offset: number, kind: SchemeSym, goal: number | false | SchemeSym) {
    this.target = target; this.origin = origin; this.offset = offset; this.kind = kind; this.goal = goal;
    const b = target.buffer;
    [this.logicalLo, this.logicalHi] = rowBounds(b, false);
    this.width = this.columns();
    const inline = this.width && Ed.inlineSource(b), list = this.width && Ed.listLanguageDisplay(b);
    this.display = inline || list || b;
    this.physicalLines = kind === physical || !!(this.win && globalThis.EdSideDiff?.active(this.win));
    this.project = inline ? p => Ed.excerptSourcePoint(b, p) ?? signal('user-error', 'The fence lost its displayed row') :
      list ? Ed.readListLanguage(list, (_, toDisplay) => toDisplay) : null;
    if (this.display !== b && !this.project) signal('user-error', 'The excerpt lost its displayed row');
    const map = this.project;
    this.lo = map ? map(this.logicalLo) : this.logicalLo;
    this.hi = map ? map(this.logicalHi) : this.logicalHi;
    this.displayOrigin = map ? map(origin) : origin;
    this.fold = this.display._foldVer;
    this.point = b.pt;
    this.displayPoint = this.point === origin ? this.displayOrigin : map ? map(this.point) : this.point;
    this.line = this.lineAt(this.displayOrigin); this.last = this.lineAt(this.hi);
    const first = this.lineAt(this.lo);
    this.first = this.lineStart(first) < Ed.bol(this.display.rope, this.lo) ? first + 1 : first;
    this.left = offset;
  }
  __print() { return '#<text-row-cursor>'; }
  private logical(p: number) {
    if (!this.project) return p;
    let a = this.logicalLo, z = this.logicalHi;
    while (a < z) { const mid = a + Math.floor((z - a) / 2); if (this.project(mid) < p) a = mid + 1; else z = mid; }
    return wholeGap(this.target.buffer, a);
  }
  private columns() {
    if (this.kind !== screen || !this.win || this.target.buffer.minibuf) return 0;
    const b = this.target.buffer, shown = Ed.inlineSource(b) ?? Ed.listLanguageDisplay(b) ?? b;
    if (this.win.buffer !== shown) return signal('user-error', 'The target is not displayed in the selected window');
    return Ed.display?.textColumns(this.win) ?? 0;
  }
  private lineAt(p: number) {
    const b = this.display;
    return this.physicalLines ? b.rope.lineOf(p) : Ed.vLineNo(b, p);
  }
  private lineStart(line: number) {
    const b = this.display;
    return this.physicalLines ? b.rope.lineStart(line) : Ed.vLineStart(b, line);
  }
  resume(work: RowWork): SchemeValue {
    const b = this.display, t = b.rope;
    if (this.point !== this.target.buffer.pt || this.fold !== b._foldVer || this.metrics !== E.metricsGen ||
        this.size !== E.sizeGen || this.width !== this.columns())
      return signal('user-error', 'The text row layout or point changed');
    if (this.result) return this.result.slice();
    if (this.first > this.last) return signal('user-error', 'No visible text row in the accessible range');
    if (this.line < this.first) {
      // The origin is hidden by a headline outside the accessible range.
      // Up cannot reach it. Down reaches the first displayed row in one step.
      if (this.left <= 0) return [this.lo + 1, this.lo + 1, false, 0, this.origin + 1, this.left];
      this.left--; this.line = this.first; this.index = 0;
    }
    for (;;) {
      const naturalStart = this.lineStart(this.line), start = wholeGap(b,
        Math.max(this.project ? (b.restriction?.s ?? 0) : this.lo, naturalStart));
      const end = wholeGap(b, Math.max(start, Math.min(this.hi, Ed.physicalContentEnd(t, Ed.eol(t, start)))));
      // Physical edge-only queries and counted physical jumps need no line text.
      if (!this.width && this.index === null && this.left && (this.goal === edgeOnly || typeof this.goal === 'number')) {
        const next = Math.max(this.first, Math.min(this.last, this.line + this.left));
        this.left -= next - this.line;
        if (next !== this.line) { this.line = next; this.index = 0; continue; }
      }
      const page = this.width && this.win?.view ? Ed.display.pageTextLayout(this.win, b, start, end) : undefined;
      try {
        // A logical goal is relative to the natural line, even when point-min
        // clips its prefix. Only the returned positions are clipped.
        // Only a painted EOL caret can create an otherwise empty wrapped row.
        const endCaret = this.width > 0 && this.displayPoint === end && (b.evilState === 'emacs' || b.evilState === 'insert');
        const rows = page ?? (this.width || this.goal !== edgeOnly ?
          cellRows(b, this.width ? start : naturalStart, end, this.width, endCaret) : null);
        const requestedColumn = typeof this.goal === 'number' ? this.goal : this.column ?? 0;
        if (rows instanceof CellRows && !rows.cover(work,
          this.index === null ? Math.min(end, this.displayOrigin) : this.index === -1 ? end : rows.startOf(this.index),
          Math.max(0, this.left), requestedColumn)) return this;
        const count = rows?.count ?? 1;
        const index: number = this.index === -1 ? count - 1 : this.index ?? rows?.rowAt(Math.min(end, this.displayOrigin)) ?? 0;
        if (this.column === null && rows && this.goal === false) {
          const ownStart = Ed.bol(t, this.displayOrigin);
          if (ownStart > end) {
            // A position in hidden text uses its own logical column, though
            // navigation starts from the enclosing displayed headline.
            const ownEnd = Math.min(this.hi, Ed.physicalContentEnd(t, Ed.eol(t, ownStart)));
            const origin = cellRows(b, ownStart, ownEnd, 0);
            if (!origin.cover(work, Math.min(ownEnd, this.displayOrigin), 0)) return this;
            this.column = origin.column(0, Math.min(ownEnd, this.displayOrigin));
          } else this.column = rows.column(index, Math.min(end, this.displayOrigin));
        }
        const at = Math.max(0, Math.min(count - 1, index + this.left));
        this.left -= at - index;
        const dir = Math.sign(this.left);
        if (dir && this.line + dir >= this.first && this.line + dir <= this.last) {
          this.index = at;
          if (!spend(work) || performance.now() >= work.until) return this;
          if (!this.width) {
            const next = Math.max(this.first, Math.min(this.last, this.line + this.left));
            this.left -= next - this.line; this.line = next; this.index = 0;
          } else {
            this.left -= dir; this.line += dir; this.index = dir > 0 ? 0 : -1;
          }
          continue;
        }
        const gap = (p: number) => this.logical(page ? Math.max(start, globalThis.EvilCore.graphemeEdge(b, p, false, ROW_SEGMENT)) : p) + 1;
        const beg = Math.max(start, rows?.startOf(at) ?? start), last = rows?.endOf(at) ?? end;
        const next = at + 1 < count ? last : this.line < this.last ? Math.max(this.lo, this.lineStart(this.line + 1)) : null;
        const goal = typeof this.goal === 'number' ? this.goal : this.column ?? 0;
        this.result = [gap(beg), gap(last), next === null ? false : gap(next), goal, gap(Math.max(beg, rows?.atColumn(at, goal) ?? beg)), this.left];
        return this.result.slice();
      } finally { page?.close(); }
    }
  }
}
D('window-text-row', 'TARGET POSITION OFFSET KIND BUDGET [CURSOR [COLUMN]]',
  'Return #(BEG END NEXT COLUMN LANDING SHORT) or an opaque continuation. KIND is physical, visible (logical, skipping folds) or screen. Pass #f for the original column, edge for no column work, or a cell column. Each call does at most BUDGET (1–4096) index steps, with a 2 ms deadline sampled every 64 steps. Cached rows use indexed gap/column lookup.',
  ([target, position, offset, kind, budget, cursor, col]) => {
    const pin = rowTarget(target), b = pin.buffer, [lo, hi] = rowBounds(b, false);
    if (kind !== physical && kind !== visible && kind !== screen) return signal('wrong-type-argument', 'Expected physical, visible or screen rows', kind);
    const p = wholeGap(b, rowGap(b, position, lo, hi)), n = integer(offset), steps = integer(budget);
    if (steps < 1 || steps > ROW_WORK) return signal('args-out-of-range', budget);
    const goal = L.absent(col) ? false : col === edgeOnly ? col : rowColumn(col);
    if (!L.absent(cursor) && (!(cursor instanceof TextRowCursor) || cursor.target !== pin || cursor.origin !== p ||
        cursor.offset !== n || cursor.kind !== kind || cursor.goal !== goal))
      return signal('args-out-of-range', 'Continuation does not belong to this text row query', cursor);
    const scan = cursor instanceof TextRowCursor ? cursor : new TextRowCursor(pin, p, n, kind as SchemeSym, goal as number | false | SchemeSym);
    return scan.resume({ remaining: steps, until: performance.now() + 2 });
  });

type Goal = NonNullable<EdState['cursorGoal']>;
type GoalScope = { value?: Goal };
const windowGoals = new WeakMap<EdWindow, WeakMap<EdBuffer, GoalScope>>();
const bareGoals = new WeakMap<EdBuffer, GoalScope>();
function goalMap(w: EdWindow | null) {
  if (!w) return bareGoals;
  let map = windowGoals.get(w);
  if (!map) windowGoals.set(w, map = new WeakMap());
  return map;
}
Ed.hooks.resetRowGoal = (def, b) => {
  if (L.prop(def, 'keeps-row-goal')) return;
  const map = E.sel ? windowGoals.get(E.sel) : bareGoals;
  const scope = map?.get(b);
  if (!map || !scope) return;
  map.delete(b);
  return () => { if (!map.has(b)) map.set(b, scope); };
};
D('window-goal-column', 'KIND [COLUMN]', 'Read or remember a goal owned by the current window, buffer and caret. A nonvertical command breaks the chain. Constant-time lookup; multi-cursor writes publish only on success.', ([kind, col]) => {
  const b = cur(), map = goalMap(E.sel);
  if (kind !== physical && kind !== visible && kind !== screen) return signal('wrong-type-argument', 'Expected a row kind', kind);
  const cursors = globalThis.EdCursors, secondary = cursors?.secondary();
  let scope = map.get(b);
  const saved = secondary ? E.cursorGoal : scope?.value;
  if (col === undefined) return saved && scope && saved[0] === scope && saved[2] === b.pt &&
    (saved[1] === kind || saved[3] === intern('end')) ? saved[3] : false;
  if (col !== intern('end')) rowColumn(col);
  if (!scope) map.set(b, scope = {});
  const value = [scope, kind, b.pt, col] as const;
  if (secondary) E.cursorGoal = value;
  else {
    const owner = scope, publish = () => { if (map.get(b) === owner) owner.value = value; };
    if (!cursors?.afterPublication?.(b, publish)) publish();
  }
  return false;
});

D('scroll-linked-windows!', 'COUNT MOVE-POINT?', 'Scroll the selected linked comparison by COUNT rows. Return #f when no comparison owns scrolling. The comparison backend bounds viewport work.', ([n, move]) => {
  const count = integer(n), w = E.sel;
  if (move !== true && move !== false) return signal('wrong-type-argument', 'Expected a boolean', move);
  return !!w && !!globalThis.EdSideDiff?.scroll(w, count, move === true);
});

D('window-text-start', 'TARGET [POSITION]', 'Read or set the selected text viewport’s accessible text anchor, including wrapped starts. A position must be an accessible grapheme gap. O(log text), plus log projection lookups for a fence.', ([pin, position]) => {
  const b = rowTarget(pin).buffer, w = E.sel, [lo, hi] = rowBounds(b);
  if (!w || b.minibuf) return signal('user-error', 'The target has no text viewport');
  const wrap = w._wrapStart;
  const shown = wrap?.line === w.start && wrap.version === w.buffer.ver ? wrap.gap : w.start;
  const access = (toDisplay: (p: number) => number | null) => {
    if (position === undefined) {
      let a = lo, z = hi;
      while (a < z) { const mid = a + Math.floor((z - a) / 2); if (toDisplay(mid)! < shown) a = mid + 1; else z = mid; }
      return wholeGap(b, a) + 1;
    }
    const gap = wholeGap(b, rowGap(b, position, lo, hi));
    const at = toDisplay(gap);
    if (at === null) return signal('user-error', 'No displayed position for the text viewport');
    Ed.restoreViewStart(w, at);
    E.recenter = null;
    return false;
  };
  if (w.buffer === b) {
    if (position === undefined) return wholeGap(b, Math.max(lo, Math.min(hi, shown))) + 1;
    return access(p => p);
  }
  if (w.buffer === Ed.inlineSource(b)) return access(p => Ed.excerptSourcePoint(b, p));
  if (w.buffer === Ed.listLanguageDisplay(b)) {
    const result = Ed.readListLanguage(w.buffer, (_, toDisplay) => access(toDisplay));
    if (result !== null) return result;
  }
  return signal('user-error', 'The target is not displayed in the selected window');
});

/* ---------- insertion and deletion ---------- */
const asText = (x: SchemeValue) => typeof x === 'string' ? x : L.chr(x) ?? signal('wrong-type-argument', 'insert: expected a string or character, got', x);
const splitsCRLF = (t: EdText, p: number) => t.charCodeAt(p) === 10 && t.charCodeAt(p - 1) === 13;
function lineTerminator(b: EdBuffer, p = b.pt) {
  const t = b.rope, e = Ed.eol(t, p);
  if (e < t.length) return splitsCRLF(t, e) ? '\r\n' : '\n';
  // The last logical row excludes the separator that keeps the closer on its own row.
  const owner = Ed.typedEditSource(b), fence = owner.excerpt && Ed.excerptBounds(owner), source = owner.excerpt?.source;
  if (fence && source) return fence.terminator || (splitsCRLF(source.rope, fence.start - 1) ? '\r\n' : '\n');
  return p > 0 && splitsCRLF(t, t.lastIndexOf('\n', p - 1)) ? '\r\n' : '\n';
}
D('%line-terminator', '&optional POS', 'Line ending to insert at POS, defaulting to point.', ([p]) => {
  const b = cur();
  return lineTerminator(b, L.absent(p) ? b.pt : pos(b, p, positionNumber));
});
defEdit('%insert-line-break', '&optional COUNT STAY', 'Insert COUNT line breaks using the current line ending; non-#f STAY leaves point before them.', ([n, stay]) => {
  const count = optNum(n, 1);
  if (count <= 0) return false;
  const b = cur(), text = lineTerminator(b).repeat(count), p = b.pt;
  // Some motions (including the end of a folded row) still land on the LF.
  const at = splitsCRLF(b.rope, p) ? p - 1 : p;
  if (at === p) Ed.insertText(b, text);
  else Ed.replaceText(b, at, at, text);
  b.pt = truthy(stay ?? false) ? at : at + text.length;
  return false;
});
defEdit('insert', '&rest ARGS', 'Insert strings or characters at point.', a => { const b = cur(); Ed.insertText(b, a.map(asText).join('')); return false; });
defEdit('insert-char', 'CHAR &optional COUNT', 'Insert COUNT copies of CHAR.', ([c, n]) => { Ed.insertText(cur(), L.chr(c)!.repeat(optNum(n, 1))); return false; });
defEdit('delete-region', 'START END', 'Delete the text between START and END.', ([s, e]) => { const b = cur(), [a, z] = region(b, s, e); Ed.deleteText(b, a, z); return false; });
defEdit('replace-region', 'START END TEXT', 'Replace the accessible region between START and END with TEXT. Point after the region follows the text.', ([s, e, text]) => {
  const b = cur(), [a, z] = region(b, s, e, positionNumber); Ed.replaceText(b, a, z, str(text)); return false;
});
defEdit('delete-and-extract-region', 'START END', 'Delete the text and return it.', ([s, e]) => { const b = cur(), [a, z] = region(b, s, e); return Ed.deleteText(b, a, z); });
function splitsEditingUnit(t: EdText, p: number) {
  return splitsCRLF(t, p) || globalThis.EdOT.splitsPair(t, p);
}
Ed.splitsEditingUnit = splitsEditingUnit;
cmdEdit('delete-char', '*p', 'N', 'Delete the N characters after point (before point if N is negative). Count CRLF as one character.', ([n]) => {
  const b = cur(), t = b.rope, count = num(n);
  if (!count) return false;
  const step = Math.sign(count), lo = b.restriction?.s ?? 0, hi = b.restriction?.e ?? t.length;
  const start = splitsEditingUnit(t, b.pt) ? b.pt - step : b.pt;
  if (start + Math.max(0, count) > hi) signal('end-of-buffer');
  if (start + Math.min(0, count) < lo) signal('beginning-of-buffer');
  let end = start;
  for (let k = Math.abs(count); k > 0; k--) {
    end += step;
    if (splitsEditingUnit(t, end)) end += step;
    if (end > hi) signal('end-of-buffer');
    if (end < lo) signal('beginning-of-buffer');
  }
  Ed.deleteText(b, start, end); return false;
});
D('buffer-substring', 'START END', 'Text between START and END.', ([s, e]) => { const b = cur(), [a, z] = region(b, s, e); return b.rope.slice(a, z); });
alias('buffer-substring-no-properties', 'buffer-substring');
const propertyName = (x: SchemeValue): string => x instanceof Sym ? x.name : signal('wrong-type-argument', 'expected a property symbol', x) as never;
D('put-text-property', 'START END PROPERTY VALUE &optional BUFFER', 'Set PROPERTY to VALUE on [START, END) in BUFFER (default current). A face is a built-in face name; other properties hold arbitrary Scheme values.', ([s, e, key, value, bb]) => {
  const b = Ed.toBuffer(bb), [a, z] = region(b, s, e), name = propertyName(key);
  if (name === 'face' && (!(typeof value === 'string' || value instanceof Sym) || !Ed.validTextFace(String(value))))
    signal('wrong-type-argument', 'expected a built-in text face name', value);
  Ed.setTextProperty(b, a, z, name, value, false);
  return value;
});
D('get-text-property', 'POSITION PROPERTY &optional BUFFER', 'Return the value of PROPERTY on the character at POSITION in BUFFER, or #f if absent.', ([p, key, bb]) => {
  const b = Ed.toBuffer(bb), at = pos(b, p), name = propertyName(key);
  return at === (b.restriction?.e ?? b.rope.length) ? false : Ed.getTextProperty(b, at, name);
});
D('remove-text-property', 'START END PROPERTY &optional BUFFER', 'Remove PROPERTY only within [START, END) in BUFFER. Return #t if a value was removed.', ([s, e, key, bb]) => {
  const b = Ed.toBuffer(bb), [a, z] = region(b, s, e);
  return Ed.setTextProperty(b, a, z, propertyName(key), false, true);
});
D('buffer-string', '', 'The accessible text of the current buffer.', () => { const b = cur(), q = b.restriction; return q ? b.rope.slice(q.s, q.e) : b.text; });
defEdit('erase-buffer', '', 'Delete the entire contents of the current buffer.', () => { const b = cur(); Ed.deleteText(b, b.restriction?.s ?? 0, b.restriction?.e ?? b.rope.length); return false; });
L.defvar('self-insert-handlers', false, 'Table of typed characters (strings) to synchronous procedures. A handler receives the repeated text; its staged edits are applied only on a non-#f return, before ordinary self insertion, and it is not redispatched recursively.');
cmdEdit('self-insert-command', '*p', 'N', 'Insert the character you typed, N times.', ([n]) => {
  const c = L.chr(L.get('last-command-event'));
  if (c === null || c === undefined) return false;
  Ed.insertText(cur(), c.repeat(Math.max(0, optNum(n, 1))));
  return false;
});
CMD('clipboard-yank', '*', '', 'Insert text pasted from the system clipboard.', () => { const s = E.pasteText; if (s) { const b = cur(); b.mark = b.pt; Ed.insertText(b, s); Ed.pushKill(s); } return false; });
D('skip-chars-forward', 'STRING &optional LIM', 'Move forward over characters in STRING (a set like "a-z" or "^ \\n").', ([s, lim]) => skipChars(s, lim, 1));
D('skip-chars-backward', 'STRING &optional LIM', 'Move backward over characters in STRING.', ([s, lim]) => skipChars(s, lim, -1));
function skipChars(set: SchemeValue, lim: SchemeValue, dir: number) {
  const b = cur(); let neg = false, body = str(set);
  if (body[0] === '^') { neg = true; body = body.slice(1); }
  const re = new RegExp('[' + body.replace(/[\]\\[]/g, '\\$&') + ']', 'u');
  const ok = (c: string | undefined) => c !== undefined && re.test(c) !== neg;
  const stop = L.absent(lim) ? (dir > 0 ? b.restriction?.e ?? b.rope.length : b.restriction?.s ?? 0) : clampPos(b, num(lim) - 1);
  const start = b.pt;
  if (dir > 0) while (b.pt < stop && ok(b.rope.at(b.pt))) b.pt++;
  else while (b.pt > stop && ok(b.rope.at(b.pt - 1))) b.pt--;
  return b.pt - start;
}
/* ---------- Emacs-syntax regular expressions and match data ---------- */
/* Emacs regexp syntax → JS RegExp source. In Emacs, \( \) \| \{ \} are operators and bare ( ) | { } are literals. */
function emacsRe(src: string) {
  let out = '', k = 0, inClass = false;
  while (k < src.length) {
    const c = src[k];
    if (inClass) {
      if (src.startsWith('[:', k)) {
        const e = src.indexOf(':]', k);
        if (e < 0) return signal('invalid-regexp', 'Unterminated character class');
        const nm = src.slice(k + 2, e);
        out += ({ space: '\\s', alpha: '\\p{L}', digit: '0-9', alnum: '\\p{L}\\p{N}', upper: '\\p{Lu}', lower: '\\p{Ll}', word: '\\w', blank: ' \\t', punct: '\\p{P}' } as Record<string, string>)[nm] || '';
        k = e + 2; continue;
      }
      if (c === ']' && out[out.length - 1] !== '[') { inClass = false; out += ']'; k++; continue; }
      out += (c === '\\' || (c === '[')) ? '\\' + c : c; k++; continue;
    }
    if (c === '[') { inClass = true; out += '['; k++; if (src[k] === '^') { out += '^'; k++; } if (src[k] === ']') { out += '\\]'; k++; } continue; }
    if (c === '\\') {
      const d = src[k + 1]; k += 2;
      if ('()|{}'.includes(d)) out += d === '(' && src.startsWith('?:', k) ? '(?:' + (k += 2, '') : d;
      else if (d === '`') out += '^';
      else if (d === "'") out += '$';
      else if (d === '_') { out += '\\b'; k++; }
      else if (d === '<' || d === '>') out += '\\b';
      else if (d === 's') { const cl = src[k++]; out += cl === '-' || cl === ' ' ? '\\s' : '\\p{P}'; }
      else if (d === 'S') { k++; out += '\\S'; }
      else if (/[wWbB1-9]/.test(d)) out += '\\' + d;
      else out += '\\' + d;
      continue;
    }
    if ('()|{}/'.includes(c)) { out += '\\' + c; k++; continue; }
    out += c; k++;
  }
  try { return new RegExp(out, 'mu'); }
  catch (e) { signal('invalid-regexp', e.message); }
}
Ed.emacsSearchSource = source => emacsRe(source)!.source;
/* The groups of the last match: [start, end] each, or null for a group that did not take part. */
let matchData: ([number, number] | null)[] = [];
/* A match, or the one-string array searchStr makes for a plain search. */
interface PrimsMatch { length: number; [g: number]: string; index?: number; indices?: RegExpIndicesArray }
function setMatchData(m: PrimsMatch | null, offset: number) {
  matchData = [];
  if (!m) return;
  for (let g = 0; g < m.length; g++) {
    if (m[g] === undefined) { matchData.push(null); continue; }
    const s = m.indices ? m.indices[g]![0] : (g === 0 ? m.index! : m.index! + m[0].indexOf(m[g]));
    matchData.push([s + offset, s + offset + m[g].length]);
  }
}
D('string-match', 'REGEXP STRING [START]', 'Index of the first match of the Emacs-syntax REGEXP in STRING, or #f.', ([re, s, st]) => {
  const r = new RegExp(emacsRe(str(re))!.source, 'gmud'); r.lastIndex = typeof st === 'number' ? st : 0;
  const m = r.exec(str(s)); matchOneBased = false; setMatchData(m, 0); return m ? m.index : false;
});
D('string-match-p', 'REGEXP STRING [START', 'Like string-match, without changing the match data.', ([re, s, st]) => {
  const r = new RegExp(emacsRe(str(re))!.source, 'gmu'); r.lastIndex = typeof st === 'number' ? st : 0;
  const m = r.exec(str(s)); return m ? m.index : false;
});
D('match-beginning', 'SUBEXP', 'Start of group SUBEXP in the last match.', ([n]) => matchData[n as number] ? matchData[n as number]![0] + (matchOneBased ? 1 : 0) : false);
D('match-end', 'SUBEXP', 'End of group SUBEXP in the last match.', ([n]) => matchData[n as number] ? matchData[n as number]![1] + (matchOneBased ? 1 : 0) : false);
let matchOneBased = false;

/* ---------- searching ---------- */
D('buffer-find-string', 'LITERAL FROM TO [COUNT]', 'Position of the COUNTth (default first) nonoverlapping exact LITERAL from FROM towards TO, or #f. Both ends of the match must fit between these accessible positions. An empty literal matches once at FROM. Does not move point or change match data.', ([s, from, to, count]) => {
  const b = cur(), r = b.rope, needle = str(s), a = pos(b, from, positionNumber), z = pos(b, to, positionNumber);
  let left = L.absent(count) ? 1 : L.S.int(count);
  if (left < 1) return signal('args-out-of-range', count);
  const size = needle.length;
  if (!size) return left === 1 ? a + 1 : false;
  const forward = a <= z, lo = Math.min(a, z), slots = Math.abs(z - a) - size + 1;
  if (slots <= 0 || left * size > Math.abs(z - a)) return false;
  if (left === 1 && (forward ? z === r.length : z === 0)) {
    const hit = forward ? r.indexOf(needle, a) : r.lastIndexOf(needle, a - needle.length);
    return hit < 0 ? false : hit + 1;
  }
  // Stop at an interior bound even on misses. Overlap the windows so a literal can cross their edges.
  const text = r.flat ?? r, step = Math.max(4096, size);
  let next = forward ? a : a - size;
  for (let i = 0; i < slots; i += step) {
    const n = Math.min(step, slots - i), start = forward ? lo + i : lo + slots - i - n;
    let at = forward ? Math.max(0, next - start) : Math.min(n - 1, next - start);
    if (at < 0 || at >= n) continue;
    const window = text.slice(start, start + n + size - 1);
    while (at >= 0 && at < n) {
      const hit = forward ? window.indexOf(needle, at) : window.lastIndexOf(needle, at);
      if (hit < 0) break;
      if (--left === 0) return start + hit + 1;
      at = hit + (forward ? size : -size);
      next = start + at;
    }
  }
  return false;
});
D('search-forward', 'STRING &optional BOUND NOERROR COUNT', 'Search forward for STRING; move point to the end of the match.', ([s, bound, noerr, count]) => searchStr(s, bound, noerr, count, 1));
D('search-backward', 'STRING &optional BOUND NOERROR COUNT', 'Search backward for STRING; move point to the start of the match.', ([s, bound, noerr, count]) => searchStr(s, bound, noerr, count, -1));
function searchStr(s: SchemeValue, bound: SchemeValue, noerr: SchemeValue, count: SchemeValue, dir: number) {
  const b = cur(), needle = str(s);
  const fold = truthy(L.get('case-fold-search')) && needle === needle.toLowerCase();
  /* Keep whole-string lowercasing: Unicode can expand, affecting the existing match offsets. */
  const folded = fold ? b.text.toLowerCase() : null;
  const lim = L.absent(bound) ? (b.restriction ? dir > 0 ? b.restriction.e : b.restriction.s : null) : clampPos(b, num(bound) - 1);
  let p = b.pt, n = optNum(count, 1); if (n < 0) { dir = -dir; n = -n; }
  for (let k = 0; k < n; k++) {
    const start = dir > 0 ? p : p - needle.length;
    const hay = folded ?? (Number.isInteger(start) && start >= 0 && start <= b.rope.length ? b.rope : b.text);
    const i = dir > 0 ? hay.indexOf(needle, start) : (p - 1 >= 0 ? hay.lastIndexOf(needle, start) : -1);
    const ok = i >= 0 && (lim === null || (dir > 0 ? i + needle.length <= lim : i >= lim));
    if (!ok) return failSearch(b, noerr, lim, dir, s);
    matchOneBased = true; setMatchData([needle], i); matchData[0] = [i, i + needle.length];
    p = dir > 0 ? i + needle.length : i;
  }
  b.pt = p; return p + 1;
}
function failSearch(b: EdBuffer, noerr: SchemeValue, lim: number | null, dir: number, what: SchemeValue) {
  if (!truthy(noerr)) signal('search-failed', what);
  if (noerr !== T) b.pt = lim !== null ? lim : (dir > 0 ? b.restriction?.e ?? b.rope.length : b.restriction?.s ?? 0);
  return false;
}
function reSearch(re: SchemeValue, bound: SchemeValue, noerr: SchemeValue, count: SchemeValue, dir: number) {
  const b = cur();
  const src = emacsRe(str(re))!.source;
  const fold = truthy(L.get('case-fold-search')) && re === (re as string).toLowerCase();
  const rx = new RegExp(src, 'gmud' + (fold ? 'i' : ''));
  const lim = L.absent(bound) ? (b.restriction ? dir > 0 ? b.restriction.e : b.restriction.s : null) : clampPos(b, num(bound) - 1);
  let n = optNum(count, 1), p = b.pt;
  for (let k = 0; k < n; k++) {
    let m: RegExpExecArray | null = null;
    if (dir > 0) { rx.lastIndex = p; m = rx.exec(b.text); }
    else { rx.lastIndex = lim ?? 0; for (let x: RegExpExecArray | null; (x = rx.exec(b.text)) && x.index < p;) { m = x; if (x[0] === '') rx.lastIndex++; } }
    if (!m || (lim !== null && (dir > 0 ? m.index + m[0].length > lim : m.index < lim))) return failSearch(b, noerr, lim, dir, re);
    matchOneBased = true; setMatchData(m, 0);
    p = dir > 0 ? m.index + m[0].length : m.index;
  }
  b.pt = p; return p + 1;
}
D('re-search-forward', 'REGEXP &optional BOUND NOERROR COUNT', 'Search forward for REGEXP (Emacs syntax).', ([r, b, n, c]) => reSearch(r, b, n, c, 1));
D('re-search-backward', 'REGEXP &optional BOUND NOERROR COUNT', 'Search backward for REGEXP (Emacs syntax).', ([r, b, n, c]) => reSearch(r, b, n, c, -1));
D('looking-at', 'REGEXP', 'Non-nil if the text after point matches REGEXP.', ([re]) => {
  const b = cur(), rx = new RegExp(emacsRe(str(re))!.source, 'ymud'); rx.lastIndex = b.pt;
  const m = rx.exec(b.text); if (m) { matchOneBased = true; setMatchData(m, 0); } return bool(m);
});
D('looking-back', 'REGEXP &optional LIMIT', 'Non-nil if the text before point ends with a match for REGEXP.', ([re]) => {
  const b = cur(), rx = new RegExp('(?:' + emacsRe(str(re))!.source + ')$', 'u');
  return bool(rx.test(b.rope.slice(Math.max(0, b.pt - 500), b.pt)));
});
D('match-string', 'NUM &optional STRING', 'Text matched by group NUM of the last search.', ([n, s]) => {
  const d = matchData[num(n)]; if (!d) return false;
  return typeof s === 'string' ? s.slice(d[0], d[1]) : cur().rope.slice(d[0], d[1]);
});
defEdit('replace-match', 'NEWTEXT', 'Replace the text of the last buffer match with NEWTEXT (\\& and \\N refer to the match).', ([nt]) => {
  const b = cur();
  // Legacy match-data has no occurrence or revision. Never interpret it as
  // an offset in a composition; bounded mode commands have their own reader.
  if (b.excerptList) requireReplacementSource(b);
  Ed.checkRO(b);
  const md = matchData, d = md[0]; if (!d) signal('error', 'No previous search');
  const groups = md.map(g => g ? b.rope.slice(g[0], g[1]) : '');
  const rep = str(nt).replace(/\\(&|\d)/g, (m, g) => g === '&' ? groups[0] : (groups[+g] ?? ''));
  b.pt = d![0]; Ed.deleteText(b, d![0], d![1]); b.pt = d![0]; Ed.insertText(b, rep); return false;
});

/* ---------- mark, region, kill ring ---------- */
D('mark', '&optional FORCE', 'Position of the mark, or nil if it is not set.', () => cur().mark === null ? false : cur().mark! + 1);
D('set-mark', 'POS', 'Set the mark to POS and activate it.', ([p]) => { const b = cur(); if (p === false) { b.mark = null; b.markActive = false; } else { b.mark = pos(b, p); b.markActive = true; E.keepMark = true; } return p; });
D('%push-mark!', '&optional POS NOMSG ACTIVATE', 'Install the new mark and return a tracked copy of the displaced mark, or #f.', ([p, nomsg, act]) => {
  const b = cur(), at = L.absent(p) ? b.pt : pos(b, p);
  const previous = b.mark !== null && b.mark !== at ? b.marker(b.mark) : false;
  b.mark = at; b.markActive = truthy(act);
  if (b.markActive) E.keepMark = true;
  if (!truthy(nomsg)) Ed.message('Mark set'); return previous;
});
D('region-beginning', '', 'Start of the region.', () => { const b = cur(); if (b.mark === null) signal('error', 'The mark is not set now, so there is no region'); return Math.min(b.pt, b.mark!) + 1; });
D('region-end', '', 'End of the region.', () => { const b = cur(); if (b.mark === null) signal('error', 'The mark is not set now, so there is no region'); return Math.max(b.pt, b.mark!) + 1; });
D('region-active-p', '', 'Non-nil if the region is active.', () => bool(cur().markActive && cur().mark !== null));
alias('use-region-p', 'region-active-p');
D('deactivate-mark!', '', 'Deactivate the mark without changing its position.', () => { cur().markActive = false; return false; });
D('activate-mark', '', 'Activate the mark.', () => { const b = cur(); if (b.mark !== null) { b.markActive = true; E.keepMark = true; } return false; });
Ed.pushKill = (text: string, b = cur()) => {
  const state = Ed.yankState(b), ring = state.killRing, limit = 60;
  if (ring.length >= limit) ring.length = limit - 1;
  ring.unshift(text); state.killIdx = 0;
};
function toClipboard(b: EdBuffer, s: string) {
  if (Ed.yankState(b) === E && !globalThis.EdCursors?.secondary()) Ed.afterTextPublication(b, () => host.setClipboard(s));
}
function setKill(f: (b: EdBuffer) => void) {
  const b = cur();
  if (globalThis.EdCursors?.replaying()) f(b);
  else Ed.afterMappedEdit(b, () => f(b));
  return false;
}
D('kill-new', 'STRING', 'Make STRING the latest kill.', ([s]) => {
  const text = str(s);
  return setKill(b => { Ed.pushKill(text, b); toClipboard(b, text); });
});
D('kill-append', 'STRING BEFORE-P', 'Append STRING to the latest kill (prepend if BEFORE-P).', ([s, before]) => {
  const text = str(s);
  return setKill(b => {
    const ring = Ed.yankState(b).killRing;
    if (!ring.length) Ed.pushKill(text, b);
    else ring[0] = truthy(before) ? text + ring[0] : ring[0] + text;
    toClipboard(b, ring[0]);
  });
});
D('current-kill', 'N', 'The Nth most recent kill.', ([n]) => { const ring = Ed.yankState().killRing; if (!ring.length) signal('error', 'Kill ring is empty'); return ring[((num(n) % ring.length) + ring.length) % ring.length]; });
D('%list-kill-line-end', 'COUNT', 'Natural endpoint of kill-line in a list, or #f outside a list.', ([count]) => {
  const b = cur(), n = L.absent(count) ? null : num(count);
  const r = Ed.resolveListLineRange(b, (t, offset) => {
    const p = b.pt + offset;
    if (n !== null) {
      const line = t.lineOf(p) + n;
      return [p, line > t.lineOf(t.length) ? t.length : t.lineStart(line)];
    }
    if (p === t.length) return signal('end-of-buffer');
    const e = Ed.eol(t, p), end = Ed.physicalContentEnd(t, e);
    for (let k = p; k < end; k++) {
      const unit = t.charCodeAt(k);
      if (unit !== 32 && unit !== 9) return [p, end];
    }
    return [p, Math.min(t.length, e + 1)];
  });
  return r ? r[1] + 1 : false;
});
D('after-mapped-edit!', 'THUNK', 'Run THUNK after a successful mapped text command, or immediately outside one.', ([fn]) => {
  const thunk = L.toFn(fn);
  Ed.afterMappedEdit(cur(), () => { L.callProc(thunk, []); });
  return false;
});

D('kill-ring-length', '', 'Number of entries in the current cursor’s kill ring.', () => Ed.yankState().killRing.length);
getter('kill-ring-index', () => Ed.yankState().killIdx, v => { Ed.yankState().killIdx = num(v); });
D('%push-kill!', 'TEXT', 'Remember TEXT in the current kill ring without writing to the clipboard.', ([text]) => { Ed.pushKill(str(text)); return false; });

const readClipboard = D<SchemeProcedure>('read-clipboard', 'SELECTION [POLICY]', 'Read a native selection, or #f if unavailable. #t ignores the editor’s last write; yank uses the buffer’s kill ring when it is isolated.', ([selection, policy]) =>
  clipboardText(selection, policy, false) as SchemeValue);
function clipboardText(selection: SchemeValue, policy: SchemeValue, suspend: boolean) {
  const clipboard = E.frame?.backend?.clipboard, implicit = policy === intern('yank');
  const name = selection === intern('clipboard') ? 'clipboard' : selection === intern('primary') ? 'primary' :
    signal('wrong-type-argument', 'Expected clipboard or primary', selection);
  if (!clipboard || name === 'primary' && !clipboard.primary || implicit && Ed.yankState() !== E) return false;
  if (!suspend) return signal('cannot-block', 'Reading the native clipboard requires a cooperative command');
  return Ed.display.readClipboard(name, text => text && (implicit || !truthy(policy) || text !== Ed.host.clipboard) ? text : false);
}
readClipboard.gen = function* ([selection, changed]) {
  const text = clipboardText(selection, changed, L.S.canSuspendHere());
  return text instanceof Promise ? (yield new L.S.Block(text, 'read-clipboard')) as SchemeValue : text;
};
Ed.yankText = text => { L.call('emacs--yank-clipboard-text', [text]); };

/* ---------- buffers ---------- */
D('current-buffer', '', 'The current buffer.', () => cur());
D('buffer-name', '&optional BUFFER', 'Name of BUFFER.', ([b]) => Ed.toBuffer(b).name);
D('buffer-id', '[BUFFER]', 'The stable identity of BUFFER: a local creation number or a shared string ID.', ([b]) => Ed.toBuffer(b).id);
D('get-buffer', 'NAME', 'The buffer named NAME, or nil.', ([n]) => n instanceof Ed.Buffer ? n : (Ed.getBuffer(str(n)) || false));
D('get-buffer-create', 'NAME', 'The buffer named NAME, created if needed.', ([n]) => n instanceof Ed.Buffer ? n : Ed.getBufferCreate(str(n)));
D('bufferp', 'OBJECT', 'Non-nil if OBJECT is a buffer.', ([b]) => bool(b instanceof Ed.Buffer));
D('buffer-list', '', 'List of all live buffers.', () => listOf(E.buffers.slice()));
D('other-buffer', '', 'The buffer the selected window would switch to by default.', () => Ed.otherBuffer());
D('buffer-completion-names', '', 'Names of live, non-internal buffers, in buffer-list order.', () => Ed.bufferNames());
D('command-completion-names', '', 'Names of commands in completion order.', () => Ed.commandNames());
D('buffer-completion-annotation', 'NAME', 'Minibuffer annotation for a buffer name.', ([name]) => Ed.annotateBuffer(str(name)));
D('command-completion-annotation', 'NAME', 'Minibuffer annotation for a command name.', ([name]) => Ed.annotateCommand(str(name)));
D('file-completion-annotation', 'NAME', 'Minibuffer annotation for a file name.', ([name]) => Ed.annotateFile(str(name)));
// Do not scan the open buffer list for each saved file in a large table.
D('saved-file-names', '[UNVISITED]', 'Names in the saved-file store. With UNVISITED, omit files visited by a live buffer.', ([unvisited]) => {
  const files = Ed.Store.list();
  if (!truthy(unvisited)) return files;
  const visited = new Set(E.buffers.map(b => b.file));
  return files.filter(file => !visited.has(file));
});
D('set-buffer', 'BUFFER', 'Make BUFFER current for Lisp code (the window does not change).', ([b]) => { E.current = Ed.toBuffer(b); return E.current; });
D('make-fence-excerpt', 'SOURCE POSITION NAME', 'Create a fileless buffer showing the logical fenced body at POSITION in SOURCE.', ([s, p, n]) => {
  const b = Ed.toBuffer(s); return Ed.makeFenceExcerpt(b, pos(b, p, positionNumber), str(n));
});
D('tangle-target-names', 'NOTE BASE', 'Target names in planner order, without executing or expanding a block.', ([note, base]) => {
  const b = Ed.toBuffer(note);
  if (!E.buffers.includes(b) || b.excerpt || b.excerptList || b.restriction || b.fileFormat?.binary)
    return signal('user-error', 'Tangle preview needs a live, widened source note');
  return listOf(EdBabelCore.tangleSourceIndex(b, str(base)).names);
});
D('make-tangle-preview', 'NOTE BASE TARGET', 'Open a live projection of one planner output, without writing the target.', ([note, base, target]) =>
  Ed.makeTanglePreview(Ed.toBuffer(note), str(base), str(target)));
D('tangle-preview-bytes', 'VIEW', 'Return the exact export bytes as a hexadecimal string; never open a file to obtain its format.', ([v]) => {
  const view = Ed.toBuffer(v), tangle = view.excerptList?.tangle;
  if (!tangle || !E.buffers.includes(view) || view.restriction)
    return signal('user-error', 'Expected a live, widened, published tangle preview');
  const format = tangle.byteFormat();
  const bytes = EdFileCodec.encode(view.excerptList!.toString(), format);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 8192)
    hex += Array.from(bytes.subarray(i, i + 8192), n => n.toString(16).padStart(2, '0')).join('');
  return hex;
});
D('tangle-origin', 'VIEW POSITION', 'Return the live note and one-based source position for a literal or generated output run.', ([v, p]) => {
  const view = Ed.toBuffer(v), o = Ed.tangleOrigin(view, pos(view, p, positionNumber));
  return o ? L.cons(o.source, o.pos + 1) : false;
});
D('compose-excerpts', 'NAME PIECES', 'Create a fileless live excerpt list. Each piece is a literal or #(LIVE-BUFFER BEGIN END [SOURCE-TOKEN]), with one-based, end-exclusive positions. A stale token refuses the entire recipe.', ([n, rows]) => {
  if (!globalThis.EdExcerptLists) return signal('user-error', 'Excerpt lists are not available in this host');
  const pieces: EdExcerptPiece[] = [];
  while (rows instanceof L.Pair) {
    if (pieces.length === globalThis.EdExcerptLists.limits.pieces) return signal('user-error', 'Too many pieces in this excerpt page');
    const piece = rows.car; rows = rows.cdr;
    if (typeof piece === 'string') pieces.push(piece);
    else {
      if (!Array.isArray(piece) || (piece.length !== 3 && piece.length !== 4) || !(piece[0] instanceof Ed.Buffer))
        return signal('wrong-type-argument', 'Expected a literal or #(LIVE-BUFFER BEGIN END [SOURCE-TOKEN])');
      if (piece.length === 4 && piece[3] !== Ed.excerptSourceToken(piece[0]))
        return signal('user-error', 'Excerpt source changed; refresh the results or select the regions again');
      pieces.push({ source: piece[0], start: L.S.int(piece[1]) - 1, end: L.S.int(piece[2]) - 1 });
    }
  }
  if (rows !== NIL) return signal('wrong-type-argument', 'Expected a proper list of pieces');
  return Ed.makeExcerptList(str(n), pieces);
});
D('projection-location', 'VIEW POSITION [SIDE]', 'Return (SOURCE . POSITION) in the live occurrence, or #f on synthetic, masked or retired text. SIDE at a seam is left or right (default: right, left at EOF).', ([v, p, side]) => {
  if (!(v instanceof Ed.Buffer) || !v.excerptList || !E.buffers.includes(v)) return false;
  const at = L.S.int(p) - 1, q = v.restriction;
  if (q && (at < q.s || at > q.e)) return false;
  if (!L.absent(side) && side !== intern('left') && side !== intern('right'))
    return signal('wrong-type-argument', 'Expected left or right');
  if (L.absent(side) && at === v.pt && E.current === v) {
    const o = Ed.listOccurrence(v);
    return o ? L.cons(o.source, o.start + at - o.base + 1) : false;
  }
  const affinity = L.absent(side) ? (q && at === q.e ? 'left' : undefined) : side === intern('left') ? 'left' : 'right';
  if (q && (at === q.s && affinity === 'left' || at === q.e && affinity === 'right')) return false;
  const target = v.excerptList.location(at, affinity);
  return target ? L.cons(target.source, target.pos + 1) : false;
});
for (const side of ['left', 'right'] as const) {
  CMD('excerpt-list-focus-' + side, '', '', 'Choose the ' + side + ' occurrence at a seam for editing.', () => {
    Ed.focusListSide(cur(), side); return false;
  });
}
D('excerpt-source-token', 'BUFFER', 'An identity token for a queued source range; compare again after any wait, even if a reload left the same bytes.', ([b]) => {
  if (!(b instanceof Ed.Buffer) || b.excerpt || b.excerptList || !E.buffers.includes(b)) return false;
  return Ed.excerptSourceToken(b);
});
D('excerpt-buffer?', '[BUFFER]', 'Is BUFFER a fence excerpt or an ordered excerpt list, including an unavailable one?', ([b]) => {
  const view = Ed.toBuffer(b); return !!(view.excerpt || view.excerptList);
});
D('excerpt-list-buffer?', '', 'Is the current buffer an ordered excerpt list or its language context?', () => {
  const b = cur();
  return !!(b.excerptList || Ed.listLanguageDisplay(b));
});
D('excerpt-source-buffer', '[buffer]', 'The live owner of BUFFER, or #f if it is not an excerpt with a live source.', ([b]) => {
  const source = Ed.toBuffer(b).excerpt?.source; return source && E.buffers.includes(source) ? source : false;
});
D('excerpt-source-position', '', 'Source position corresponding to point in this excerpt, or #f when no longer available.', () => {
  const b = cur(), p = Ed.excerptSourcePoint(b, b.pt); return p === null ? false : p + 1;
});
function requireReplacementSource(b: EdBuffer) {
  if (b.excerptList || Ed.listLanguageDisplay(b)) signal('user-error', 'Visit the source to run replacements; an excerpt list can contain repeated or unrelated hits');
}
defEdit('check-buffer-writable!', '[SINGLE-SOURCE-ONLY?]', 'Check writability at point. With a true argument, only check that this is not an ordered excerpt list or its private language context.', ([only]) => {
  if (truthy(only)) requireReplacementSource(cur()); else Ed.checkRO(cur());
  return false;
});
D('buffer-modified-p', '&optional BUFFER', 'Non-nil if BUFFER has unsaved changes.', ([b]) => bool(Ed.toBuffer(b).modified));
D('set-buffer-modified-p', 'FLAG', 'Mark the current buffer as modified or not.', ([f]) => {
  const b = cur(); if (b.excerptList) return signal('user-error', 'An excerpt list has no saved revision; visit the source');
  b.modified = truthy(f); return f;
});
D('generate-new-buffer-name', 'NAME', 'A buffer name based on NAME that is not in use.', ([n]) => { let k = 1, s = str(n); while (Ed.getBuffer(s)) s = `${n}<${++k}>`; return s; });
Ed.freshBuffer = name => {
  const candidate = L.call('generate-new-buffer-name', [name]);
  if (typeof candidate !== 'string' || Ed.getBuffer(candidate) || (candidate !== name &&
      !(candidate.startsWith(name) && /^<\d+>$/.test(candidate.slice(name.length)))))
    return signal('user-error', `Not a fresh buffer name for ${name}`);
  return new Ed.Buffer(candidate);
};
CMD('kill-buffer', 'bKill buffer: ', '&optional BUFFER-OR-NAME', 'Kill the buffer.', ([n]) => {
  const b = Ed.toBuffer(n === undefined ? false : n);
  if (b.minibuf) return false;
  if (b.brainBody || b.brainNote) {
    if (b.saving) return signal('user-error', `${b.name}: Brain save in progress; not killing buffer`);
    if (b.modified) return signal('user-error', `${b.name}: unsaved Brain draft; not killing buffer`);
  }
  if (Ed.bufferLive(b)) {
    const save = E.current; E.current = b;
    try { Ed.runHookSafely('kill-buffer-hook', []); } finally { E.current = save; }
    const windows = Ed.windowList();
    if (windows.length > 1 && windows.some(w => w.buffer === b && w.popup)) Ed.saveWinConfig();
    Ed.unregisterBuffer(b);
    bareGoals.delete(b);
    Ed.releaseBufferReferences(b);
    Ed.jobs.cancelOwner(b);
    Ed.syntax?.retire(b);
    Ed.hooks.bufferKilled?.(b);
  }
  if (!E.buffers.length) Ed.getBufferCreate('*scratch*');
  if (b.shared && Ed.hooks.killShared) Ed.hooks.killShared(b);
  const here = Ed.windowList();
  for (const w of Ed.allWindows()) {
    windowGoals.get(w)?.delete(b);
    if (w.buffer !== b) continue;
    if (w.popup && here.includes(w) && Ed.windowList().length > 1) { Ed.deleteWindow(w, false); continue; }
    const prev = w.prev.find(Ed.bufferLive);
    Ed.setWindowBuffer(prev || E.buffers.find(x => !x.name.startsWith(' ') && x !== b) || E.buffers[0], w);
  }
  for (const w of Ed.allWindows()) w.prev = w.prev.filter(x => x !== b);
  for (const f of [E.implicit, ...E.frames]) {
    for (const tab of f.tabs) tab.buffers = tab.buffers.filter(x => x !== b);
    for (const { tab } of f.closedTabs) tab.buffers = tab.buffers.filter(x => x !== b);
  }
  if (E.current === b) E.current = E.mini ? E.minibuf : E.win!;
  Ed.runHookSafely('buffer-list-update-hook', []);
  return T;
});
CMD('rename-buffer', 'sRename buffer (to new name): ', 'NEWNAME', 'Change the current buffer’s name.', ([n]) => {
  if (Ed.getBuffer(str(n))) signal('error', `Buffer name ‘${n}’ is in use`); cur().name = n as string; return n;
});
CMD('quit-window', '', '', 'Stop showing this buffer: close its window if it was opened for it, else show the previous buffer.', () => {
  const w = E.sel!;
  if (w.popup && Ed.windowList().length > 1) { Ed.deleteWindow(w); return false; }
  const prev = w.prev.find(x => E.buffers.includes(x) && x !== w.buffer) || Ed.otherBuffer();
  Ed.setWindowBuffer(prev); return false;
});
for (const mode of ['fundamental-mode', 'scheme-mode', 'scheme-interaction-mode', 'special-mode', 'text-mode'])
  CMD(mode, '', '', `Switch the current buffer to ${Ed.MODE_NAMES[mode]} mode.`, () => Ed.switchMajorMode(cur(), mode));
D('%save-excursion', 'thunk', 'Call THUNK, then restore the current buffer and point.', ([f]) => {
  const b = cur(), p = b.pt, w = E.current;
  try { return L.apply(f, []); }
  finally { E.current = w; if (E.buffers.includes(b) || b.minibuf || Ed.inBufferEditPlan(b) || Ed.listLanguageDisplay(b) || Ed.excerptBounds(b)) b.pt = Math.min(p, b.rope.length); }
});
D('%with-current-buffer', 'buffer thunk', 'Call THUNK with BUFFER current.', ([bufArg, f]) => {
  const saved = E.current;
  E.current = Ed.toBuffer(bufArg);
  try { return L.apply(f, []); } finally { E.current = saved; }
});
/* The called Scheme thunk must share its caller's timeslices and dynamic extent. */
const saveExcursion = L.S.gref('%save-excursion') as SchemeProcedure;
saveExcursion.slicesCalls = true;
saveExcursion.gen = function* ([f]) {
  const b = cur(), p = b.pt, w = E.current;
  try { return yield* L.S.applyG(f, []); }
  finally { E.current = w; if (E.buffers.includes(b) || b.minibuf || Ed.inBufferEditPlan(b) || Ed.listLanguageDisplay(b) || Ed.excerptBounds(b)) b.pt = Math.min(p, b.rope.length); }
};
const withCurrentBuffer = L.S.gref('%with-current-buffer') as SchemeProcedure;
withCurrentBuffer.slicesCalls = true;
withCurrentBuffer.gen = function* ([bufArg, f]) {
  const saved = E.current;
  E.current = Ed.toBuffer(bufArg);
  try { return yield* L.S.applyG(f, []); } finally { E.current = saved; }
};

/* ---------- windows ---------- */
D('selected-window', '', 'The selected window.', () => E.sel);
D('window-list', '', 'Every window, top to bottom, left to right.', () => listOf(Ed.windowList()));
D('window-buffer', '[window]', 'The buffer WINDOW shows.', ([w]) => (w instanceof Ed.Window ? w : E.sel!).buffer);
D('window-row-count', '[WINDOW]', 'Number of displayed text rows in WINDOW.', ([w]) => {
  const win = w instanceof Ed.Window ? w : E.sel!;
  return win.rows || Ed.windowRows(win);
});
D('window?', 'x', '#t if X is a window.', ([x]) => x instanceof Ed.Window);
D('get-buffer-window', 'buffer', 'A window showing BUFFER, or #f.', ([b]) => Ed.windowFor(Ed.toBuffer(b)) || false);
D('select-window', 'window', 'Make WINDOW the selected window.', ([w]) => { if (!(w instanceof Ed.Window)) signal('wrong-type-argument', 'expected a window, got', w); Ed.selectWindow(w as EdWindow); return w; });
D('set-window-buffer', 'window buffer', 'Show BUFFER in WINDOW of the active tab.', ([w, b]) => {
  if (!(w instanceof Ed.Window)) return signal('wrong-type-argument', 'expected a window, got', w);
  Ed.requireWindow(w);
  Ed.setWindowBuffer(Ed.toBuffer(b), w);
  return false;
});
D('window-point', '[window]', 'Point in WINDOW.', ([w]) => { const win = w instanceof Ed.Window ? w : E.sel!; return (win === E.sel ? win.buffer.pt : win.pt) + 1; });
D('set-window-point!', 'WINDOW POSITION', 'Set WINDOW’s point to an accessible POSITION without selecting it.', ([w, p]) => {
  if (!(w instanceof Ed.Window)) return signal('wrong-type-argument', 'expected a window, got', w);
  const win = w as EdWindow;
  Ed.requireWindow(win);
  win.pt = clampPos(win.buffer, num(p) - 1);
  if (win === E.sel) win.buffer.pt = win.pt;
  return false;
});
D('pop-to-buffer', 'buffer [select]', 'Show BUFFER in another window (splitting if needed) and select it unless SELECT is #f.', ([b, sel]) => { const buf = b instanceof Ed.Buffer ? b : Ed.getBufferCreate(str(b)); return Ed.popToBuffer(buf, sel === undefined || truthy(sel)); });
D('display-buffer', 'buffer', 'Show BUFFER in another window without selecting it.', ([b]) => Ed.popToBuffer(b instanceof Ed.Buffer ? b : Ed.getBufferCreate(str(b)), false));
CMD('split-window-below', 'P', '[size]', 'Split the selected window in two, one above the other (C-x 2).', () => { Ed.splitWindow(E.sel, 'below'); return E.sel; });
CMD('split-window-right', 'P', '[size]', 'Split the selected window in two, side by side (C-x 3).', () => { Ed.splitWindow(E.sel, 'right'); return E.sel; });
CMD('delete-window', '', '', 'Close the selected window (C-x 0).', () => { Ed.deleteWindow(E.sel!); return false; });
CMD('delete-other-windows', '', '', 'Make the selected window the only one (C-x 1).', () => { Ed.deleteOtherWindows(E.sel!); return false; });
D('window-geometry', '', 'Visible windows as a list of #(WINDOW LEFT TOP RIGHT BOTTOM) in frame coordinates.', () => {
  const windows = Ed.windowList(), preview = E.frame?.root && E.frame.preview;
  if (E.frame?.root && (preview || windows.some(w => !w.el))) Ed.ensureWindowDom();
  if (preview) Ed.scheduleRender();
  const rows: SchemeValue[] = [];
  for (const w of windows) {
    if (!w.el) continue;
    const r = w.el.getBoundingClientRect();
    rows.push([w, r.left, r.top, r.right, r.bottom]);
  }
  return listOf(rows);
});
alias('evil-window-split', 'split-window-below'); alias('evil-window-vsplit', 'split-window-right'); alias('evil-window-delete', 'delete-window');

/* ---------- keymaps ---------- */
function keymapOf(x: SchemeValue): EdKeymap;
function keymapOf(x: SchemeValue) { if (x instanceof Ed.Keymap) return x; if (x instanceof Sym && L.get(x.name) instanceof Ed.Keymap) return L.get(x.name) as EdKeymap; signal('wrong-type-argument', 'expected a keymap, got', x); }
D('make-sparse-keymap', '&optional NAME', 'A new empty keymap.', ([n]) => new Ed.Keymap(typeof n === 'string' ? n : null));
D('keymapp', 'OBJECT', 'Non-nil if OBJECT is a keymap.', ([x]) => bool(x instanceof Ed.Keymap));
D('kbd', 'KEYS', 'Normalize a key description such as "C-x C-f".', ([k]) => Ed.kbd(str(k)));
D('define-key', 'KEYMAP KEY DEF', 'Bind KEY to DEF in KEYMAP. DEF nil removes the binding.', ([m, k, d]) => Ed.defineKey(keymapOf(m), str(k), d));
D('keymap-set', 'KEYMAP KEY DEF', 'Bind KEY to DEF in KEYMAP.', ([m, k, d]) => Ed.defineKey(keymapOf(m), str(k), d));
D('set-keymap-parent', 'KEYMAP PARENT', 'Make KEYMAP inherit from PARENT.', ([m, p]) => { keymapOf(m).parent = p === false ? null : keymapOf(p); return p; });
D('current-global-map', '', 'The global keymap.', () => L.get('global-map'));
CMD('global-set-key', 'kSet key globally: \nCSet key to command: ', 'KEY COMMAND', 'Bind KEY to COMMAND in the global keymap.', ([k, c]) => Ed.defineKey(L.get('global-map') as EdKeymap, str(k), c));
D('global-unset-key', 'KEY', 'Remove the global binding of KEY.', ([k]) => Ed.defineKey(L.get('global-map') as EdKeymap, str(k), false));
CMD('local-set-key', 'kSet key locally: \nCSet key locally to command: ', 'KEY COMMAND', 'Bind KEY in the current major mode’s keymap.', ([k, c]) => {
  const n = cur().mode + '-map'; let km = L.get(n); if (!(km instanceof Ed.Keymap)) { km = new Ed.Keymap(n); L.set(n, km); }
  return Ed.defineKey(km as EdKeymap, str(k), c);
});
D('lookup-key', 'KEYMAP KEY', 'The binding of KEY in KEYMAP.', ([m, k]) => { const d = Ed.lookupIn(keymapOf(m), Ed.kbd(str(k)).split(' ')); return d === undefined ? false : d; });
D('key-binding', 'KEY', 'The command KEY runs in the current buffer.', ([k]) => { const d = Ed.lookupKey(Ed.kbd(str(k))); return d === undefined || d === Ed.PREFIX ? false : d; });
D('where-is-internal', 'COMMAND', 'List of keys that run COMMAND.', ([c]) => listOf(Ed.whereIs(c)));

type ActiveBinding = [key: string, definition: SchemeValue, owner: string];
function activeBindings(maps: EdKeymap[], grouped: boolean): SchemeValue[] {
  const out: SchemeValue[] = [], leaves = new Set<string>(), prefixes = new Set<string>(), ancestors = new Set<EdKeymap>();
  const walk = (start: EdKeymap, prefix: string, owner: string, rows: ActiveBinding[]) => {
    if (ancestors.has(start)) return;
    ancestors.add(start);
    // At each level lookup-in prefers a child entry to the same inherited key.
    const seen = start.parent ? new Set<string>() : null;
    const parents = start.parent ? new Set<EdKeymap>() : null;
    for (let map: EdKeymap | null | undefined = start; map && !parents?.has(map); map = map.parent) {
      parents?.add(map);
      for (const [key, raw] of map.map) {
        if (seen?.has(key)) continue;
        seen?.add(key);
        const seq = prefix ? prefix + ' ' + key : key;
        if (leaves.has(seq)) continue;
        const target = raw instanceof Sym ? L.get(raw.name) : raw;
        if (target instanceof Ed.Keymap) {
          prefixes.add(seq);
          walk(target, seq, owner, rows);
        } else if (raw !== false && !prefixes.has(seq)) {
          leaves.add(seq);
          rows.push([seq, raw, owner]);
        }
      }
    }
    ancestors.delete(start);
  };
  for (const map of maps) {
    const rows: ActiveBinding[] = [];
    walk(map, '', map.name || 'keymap', rows);
    rows.sort((a, b) => a[0].localeCompare(b[0]));
    if (grouped) { if (rows.length) out.push([rows[0][2], rows]); }
    else for (const row of rows) out.push(row);
  }
  return out;
}
D('active-bindings', '[BUFFER [SELECTOR]]', 'Vector of #(KEY DEFINITION OWNER) for effective bindings in BUFFER, in active map order. A key sequence returns at most its row; the symbol grouped returns #(OWNER ROWS) groups. A leaf shadows lower map prefixes, and a prefix shadows a lower leaf at that key.', ([buffer, key]) => {
  const maps = Ed.activeMaps(Ed.toBuffer(buffer));
  if (L.absent(key) || key === intern('grouped')) return activeBindings(maps, key === intern('grouped'));
  const seq = Ed.kbd(str(key)), parts = seq.split(' ');
  for (let i = 1; i < parts.length; i++) if (Ed.lookupWith(maps, parts.slice(0, i).join(' ')) !== Ed.PREFIX) return [];
  for (const map of maps) {
    const def = Ed.lookupIn(map, parts);
    if (def instanceof Ed.Keymap) return [];
    if (def !== undefined && def !== false) return [[seq, def, map.name || 'keymap']];
  }
  return [];
});

/* ---------- command loop from Lisp ---------- */
D('commandp', 'FUNCTION', 'Non-nil if FUNCTION can be called interactively.', ([f]) => bool(Ed.isCommand(f)));
D('prefix-numeric-value', 'RAW', 'Numeric value of a raw prefix argument.', ([p]) => Ed.prefixNumeric(p));
function immediateSpec(f: SchemeProcedure) {
  const spec = f.interactive;
  const codes = typeof spec === 'string' ? spec.split('\n').map(x => x.replace(/^[*^@]+/, '')[0] || '').join('') : null;
  // An owner command needs the initiating frame even when its spec needs no input.
  return codes !== null && !/[sMnNxXCavbBfFkKc<]/.test(codes)
      && !(f.where === 'server' && (Ed.hooks.serverCommand || Ed.hooks.localAi)) ? syncSpec(spec as string) : null;
}
function deferEditorIO(run: () => Promise<unknown>) {
  const frame = E.frame ?? E.implicit, { tab, sel, mini } = frame, buffer = E.current;
  const binding = sel?.displayBinding, { file, id } = buffer, generation = Ed.inputGeneration();
  Ed.deferCommand(async () => {
    // A cooperative interactive spec can itself wait for keyboard input.
    // Do not invoke it (even to read arguments) in a replacement context.
    if ((E.frame ?? E.implicit) !== frame || frame.tab !== tab || E.sel !== sel || sel?.displayBinding !== binding ||
        E.mini !== mini || E.current !== buffer || buffer.file !== file || buffer.id !== id || generation !== Ed.inputGeneration())
      return signal('user-error', 'Deferred command cancelled: its source or window changed');
    await run();
  });
  return L.UNSPEC;
}
const interactiveCall = D<SchemeProcedure>('call-interactively', 'COMMAND', 'Call COMMAND, reading its arguments as if invoked by a key.', ([c]) => {
  const f = L.toFn(c);
  if (L.prop(f, 'cooperative-command')) return deferEditorIO(() => Ed.runCommand(c));
  const args = immediateSpec(f);
  return args ? L.callProc(f, args) : Ed.callInteractively(c);
});
interactiveCall.slicesCalls = true;
interactiveCall.gen = function* ([c]) {
  const f = L.toFn(c), cooperative = L.prop(f, 'cooperative-command');
  if (cooperative && !L.S.canSuspendHere()) return deferEditorIO(() => Ed.runCommand(c));
  const args = immediateSpec(f);
  if (cooperative) {
    if (args) return yield* L.S.applyG(f, args);
    if (f.where === 'server' && (Ed.hooks.serverCommand || Ed.hooks.localAi))
      return (yield new L.S.Block(Ed.callInteractively(c), L.cmdName(c))) as SchemeValue;
    let spec = f.interactive;
    if (typeof spec === 'function') {
      if ((spec as SchemeProcedure).jsSpec) {
        const values = yield new L.S.Block((spec as () => Promise<SchemeValue[]>)(), L.cmdName(c));
        return yield* L.S.applyG(f, values as SchemeValue[]);
      }
      spec = yield* L.S.applyG(spec, []);
    }
    const values = typeof spec === 'string'
      ? (yield new L.S.Block(Ed.specArgs(spec), L.cmdName(c))) as SchemeValue[]
      : spec === undefined || spec === false || spec === L.UNSPEC ? [] : arr(spec);
    return yield* L.S.applyG(f, values);
  }
  if (!args) return Ed.callInteractively(c);
  // Host commands keep their direct entry: it may own an asynchronous request
  // (e.g. launching Babel). Only a Scheme callee needs this caller's safe points.
  return f.scope || f.slicesCalls ? yield* L.S.applyG(f, args) : L.callProc(f, args);
};
function syncSpec(spec: string) {
  const b = cur(), out: SchemeValue[] = [];
  for (let item of spec.split('\n')) {
    item = item.replace(/^[*^@]+/, ''); if (!item) continue;
    const c = item[0];
    if (c === 'p') out.push(Ed.prefixNumeric(E.prefixArg));
    else if (c === 'P') out.push(E.prefixArg ?? false);
    else if (c === 'r') { if (b.mark === null) signal('error', 'The mark is not set now, so there is no region'); out.push(Math.min(b.pt, b.mark!) + 1, Math.max(b.pt, b.mark!) + 1); }
    else if (c === 'd') out.push(b.pt + 1);
    else if (c === 'm') out.push(b.mark === null ? false : b.mark + 1);
    else out.push(false);
  }
  return out;
}
D('%dispatch-selected-command', 'COMMAND AFTER', 'Run COMMAND in the current command loop with its prefix and cursor context, then call AFTER.', async ([s, after]) => {
  E.keepPrefix = true;
  E.thisCommand = s; E.thisKeys = '';
  E.echo = '';
  try {
    await Ed.runSelectedCommand(s);
    return L.apply(L.toFn(after), []);
  } finally { E.keepPrefix = false; }
});
D('current-message', '', 'The current echo area message, or #f if empty.', () => E.echo || false);
CMD('universal-argument', '', '', 'Begin a numeric argument for the next command (C-u = 4, C-u C-u = 16).', () => {
  E.prefixArg = Array.isArray(E.prefixArg) ? [E.prefixArg[0] * 4] : E.uArg && typeof E.prefixArg === 'number' ? E.prefixArg : [4];
  E.uArg = true; E.uDigits = null; E.keepPrefix = true;
  E.echo = 'C-u' + ((E.prefixArg as number[])[0] > 4 ? ' C-u'.repeat(Math.log((E.prefixArg as number[])[0]) / Math.log(4) - 1) : '') + '-';
  return false;
});
CMD('keyboard-quit', '', '', 'Cancel the current operation and deactivate the mark.', () => { cur().markActive = false; E.pendingKeys = ''; signal('quit'); });
CMD('undo', '', '', 'Undo the last change.', () => {
  const b = cur();
  Ed.undoStep(b);
  if (!b.excerptList) Ed.message('Undo');
  return false;
});
CMD('undo-redo', 'P', '&optional BRANCH', 'Redo along the preferred branch. With a numeric argument, choose that child (1 = oldest).', ([branch]) => {
  const b = cur();
  Ed.redoStep(b, branch === undefined || branch === false ? undefined : Ed.prefixNumeric(branch));
  if (!b.excerptList) Ed.message('Redo');
  return false;
});
CMD('ding', '', '', 'Flash the mode line.', () => { Ed.ding(); return false; });
D('message', 'FORMAT . ARGS', 'Show a formatted message in the echo area and log it in *Messages* (~a ~s or %s %d).', ([f, ...a]) => { if (f === false) { E.echo = ''; return false; } const s = L.S.fmt(str(f), a); Ed.message(s); return s; });
D('beep', '', 'Flash the mode line.', () => { Ed.ding(); return false; });
const noWait = () => signal('error', 'Lisp code cannot stop and wait for input here; read arguments with an (interactive "s…") spec instead');
for (const n of ['read-string', 'read-from-minibuffer', 'yes-or-no-p', 'read-char', 'read-key']) D(n, '&rest ARGS', 'Not available: commands read input through their interactive spec.', noWait);
D('set-command-cooperative!', 'COMMAND', 'Allow COMMAND to wait for editor I/O. Call-interactively defers it when the caller cannot wait.',
  ([command]) => {
    if (!L.isCommand(command)) return signal('wrong-type-argument', 'expected an interactive command', command);
    L.put(command, 'cooperative-command', true);
    return command;
  });

function cannotBlock(name: string): never {
  return signal('cannot-block', `${name}: this caller cannot wait; use a suspending evaluation or call-interactively on a command marked with set-command-cooperative!`);
}
const editorIO = D<SchemeProcedure>('call-with-editor-io', 'PROCEDURE . ARGS',
  'Call PROCEDURE on this suspending Scheme thread and wait for its result. A synchronous caller signals cannot-block without starting it.',
  () => cannotBlock('call-with-editor-io'));
editorIO.gen = function* ([proc, ...args]) {
  if (!L.S.canSuspendHere()) return cannotBlock('call-with-editor-io');
  const value = yield* L.S.applyG(L.toFn(proc), args);
  const pending = value as unknown as Promise<SchemeValue>;
  return pending && typeof pending.then === 'function'
    ? (yield new L.S.Block(Promise.resolve(pending), L.cmdName(proc))) as SchemeValue : value;
};
const editorIOOrDefer = D<SchemeProcedure>('%call-with-editor-io-or-defer', 'PROCEDURE . ARGS',
  'Wait for PROCEDURE on this thread, or defer it and return an unspecified value.',
  ([proc, ...args]) => {
    const run = () => Ed.callWithEditorIO(proc, args);
    // A deferred callback has no projection transaction of its own. Run
    // it as a local command so its fence/list draft commits before return.
    return cur().excerpt || cur().excerptList
      ? deferEditorIO(() => Ed.runCommand(Object.assign(run, { interactive: '' })))
      : deferEditorIO(run);
  });
editorIOOrDefer.gen = function* (args) {
  return L.S.canSuspendHere() ? yield* editorIO.gen!(args) : editorIOOrDefer(args) as SchemeValue;
};

function blockingEditorPrimitive(name: string, args: string, doc: string, run: (args: SchemeValue[]) => Promise<SchemeValue>) {
  const fn = D<SchemeProcedure>(name, args, doc, () => cannotBlock(name));
  fn.gen = function* (args): SchemeGen {
    if (!L.S.canSuspendHere()) return cannotBlock(name);
    return (yield new L.S.Block(run(args), name)) as SchemeValue;
  };
  return fn;
}
Ed.blockingEditorPrimitive = blockingEditorPrimitive;

blockingEditorPrimitive('read-editor-key', '[PROMPT]', 'Read one raw keyboard event: #(KEY CHARACTER COMMAND REAL?). C-g is returned to the caller.', async ([prompt]) => {
  const owner = E.frame || E.implicit, saved = owner.prompt;
  owner.prompt = L.absent(prompt) ? '' : str(prompt);
  try {
    const key = await Ed.nextKey(), ch = Ed.keyChar(key), command = Ed.lookupKey(key);
    return [key, ch === null ? false : ch, command instanceof Sym ? command : false, !!E.lastKeyReal];
  } finally { owner.prompt = saved; }
});
D('unread-editor-key!', 'KEY REAL?', 'Return a raw KEY to the command loop without recording it twice.', ([key, real]) => {
  Ed.unreadKeys([str(key)], truthy(real));
  return false;
});
blockingEditorPrimitive('yield-editor-input', '', 'Give the input backend a turn; queued quit interrupts cooperative commands.', async () => {
  await Ed.yieldCommand();
  return false;
});

class SearchDisplay implements SchemeForeign {
  readonly b = cur();
  readonly w = E.sel;
  readonly point = this.b.pt;
  readonly windowStart = this.w?.start;
  readonly ver = this.b.ver;
  readonly restriction = this.b.restriction;
  readonly generation = Ed.inputGeneration();
  readonly fence = this.b.excerptList ? null : Ed.captureFenceTarget();
  state: EdIsearch | null = null;
  live() {
    return this.w === E.sel && this.b === cur() && this.ver === this.b.ver &&
      this.restriction === this.b.restriction && this.generation === Ed.inputGeneration() && (!this.fence || this.fence());
  }
  __print() { return '#<search-display>'; }
}
const searchDisplay = (v: SchemeValue) => {
  if (!(v instanceof SearchDisplay)) return signal('wrong-type-argument', 'expected a search display', v) as never;
  return v;
};
D('search-display', '', 'Capture the current window and revision for an incremental search display.', () => new SearchDisplay());
D('search-display-live?', 'DISPLAY', 'Whether DISPLAY still owns the current window and revision.', ([display]) => {
  const d = searchDisplay(display);
  return d.state === E.isearch && d.live();
});
D('search-display!', 'DISPLAY TEXT DIRECTION FAILED? WRAPPED? MATCH POSITION LAZY-CASE', 'Update an incremental search display. LAZY-CASE is the literal case mode, or #f to disable lazy matching.', ([display, text, dir, failed, wrapped, match, pt, literalCase]) => {
  const d = searchDisplay(display);
  if (!d.live()) return signal('search-stale', 'Search window or buffer changed');
  if (E.isearch !== d.state) return false;
  if (typeof pt === 'number') d.b.pt = pt - 1;
  E.isearch = d.state = { b: d.b, w: d.w, ver: d.ver, str: str(text), dir: num(dir),
    literalCase: literalCase instanceof Sym ? literalCase.name as EdIsearch['literalCase'] : null,
    failing: truthy(failed), wrapped: truthy(wrapped),
    match: match === false ? null : [(match as number[])[0] - 1, (match as number[])[1] - 1] };
  return true;
});
D('search-display-close!', 'DISPLAY', 'Remove only the incremental search display created by DISPLAY.', ([display]) => {
  const d = searchDisplay(display);
  if (E.isearch === d.state) E.isearch = null;
  return false;
});
D('search-display-restore!', 'DISPLAY', 'Restore the starting point and viewport of a live incremental search.', ([display]) => {
  const d = searchDisplay(display);
  if (d.state === E.isearch && d.live()) {
    d.b.pt = d.point;
    if (d.w && d.windowStart !== undefined) d.w.start = d.windowStart;
  }
  return false;
});
D('search-highlights!', 'SPANS [CURRENT [WINDOW [OPTION [PREVIEW?]]]]', 'Set search highlight spans in the selected window, or clear WINDOW with #f. OPTION is a symbol enabling the set. PREVIEW? selects a temporary layer.', ([rows, current, window, option, preview]) => {
  const b = cur(), w = L.absent(window) ? E.sel : window;
  if (!(w instanceof Ed.Window)) return signal('wrong-type-argument', 'expected a window');
  const sets = truthy(preview) ? Ed.searchPreviewPaint : Ed.searchPaint;
  if (rows === false) { sets.delete(w); return false; }
  if (w !== E.sel) return signal('user-error', 'Highlights can only be installed in the selected window');
  if (!Array.isArray(rows) || rows.length > 3000) return signal('args-out-of-range', 'Expected at most 3000 search spans');
  const span = (r: SchemeValue): [number, number] => {
    if (!Array.isArray(r) || r.length < 2) return signal('wrong-type-argument', 'expected #(BEG END)', r) as never;
    const a = num(r[0]) - 1, z = num(r[1]) - 1;
    if (a < (b.restriction?.s ?? 0) || a > z || z > (b.restriction?.e ?? b.rope.length)) return signal('args-out-of-range', r) as never;
    return [a, z];
  };
  if (!L.absent(option) && !(option instanceof Sym)) return signal('wrong-type-argument', 'expected a highlight option symbol');
  sets.set(w, { b, ver: b.ver, restriction: b.restriction, spans: rows.map(span),
    current: L.absent(current) ? null : span(current), option: option instanceof Sym ? option.name : null });
  return false;
});

blockingEditorPrimitive('read-minibuffer-string', 'PROMPT [INITIAL [ON-CHANGE [HISTORY [AT-ORIGIN?]]]]', 'Read a string. Call ON-CHANGE with the initial and each edited string. HISTORY: #f to forget, #t for general input, or a history name. AT-ORIGIN? runs the synchronous callback in the original view, only while it is still live. C-g quits.',
  ([prompt, initial, changed, history, atOrigin]) => {
    if (!E.frame && L.fnOrNull(intern('%image-server?'))?.([])) return signal('user-error', 'There is no frame for minibuffer input');
    const callback = L.absent(changed) ? null : L.toFn(changed);
    const origin = truthy(atOrigin) ? new SearchDisplay() : null;
    const result = Ed.readMini(str(prompt), L.absent(initial) ? '' : str(initial), null, {
      history: L.absent(history) ? [] : undefined, kind: history === true || L.absent(history) ? undefined : str(history),
      onChange: callback ? text => {
        if (!origin) { L.apply(callback, [text]); return; }
        const mini = E.current;
        E.current = origin.b;
        try { if (origin.live()) L.apply(callback, [text]); }
        finally { E.current = mini; }
      } : undefined });
    return origin ? result.then(text => origin.live() ? text : signal('search-stale', 'Search window or buffer changed')) : result;
  });
blockingEditorPrimitive('completing-read', 'PROMPT TABLE [PREDICATE [REQUIRE [INITIAL [OPTIONS]]]]',
  'Read a choice in the minibuffer. TABLE may be a list, vector, hash table, or thunk returning one. OPTIONS is an alist: kind (history and ranking), include-history (prepend accepted inputs for that kind), defer-history (record later with %record-completion!), default, label, annotate, order (ranked, source or unfiltered), incremental, on-select (key or #f, input), and on-exit (accepted input or #f if aborted). C-g quits.',
  ([prompt, table, predicate, require, initial, options]) => {
    const pred = L.absent(predicate) ? null : L.toFn(predicate);
    const snapshot = typeof table === 'function' ? L.apply(table, []) : table;
    const rows = snapshot instanceof Map ? [...snapshot.keys()] : Array.isArray(snapshot) ? snapshot : arr(snapshot);
    const choices = !pred && rows.every(row => typeof row === 'string') ? rows as string[] :
      (pred ? rows.filter(row => truthy(L.apply(pred, [row]))) : rows).map(row => {
        const key = row instanceof L.Pair ? row.car : row;
        return key instanceof Sym ? key.name : str(key);
      });
    const opts: EdMiniOpts = { require: !L.absent(require), keepOrder: true, history: [] };
    let includeHistory = false;
    let onExit: SchemeProcedure | undefined;
    if (!L.absent(options)) for (const entry of arr(options)) {
      if (!(entry instanceof L.Pair) || !(entry.car instanceof Sym)) return signal('wrong-type-argument', 'Expected a completion option pair', entry);
      const value = entry.cdr;
      switch (entry.car.name) {
        case 'kind': opts.kind = str(value); opts.history = undefined; break;
        case 'include-history': includeHistory = truthy(value); break;
        case 'defer-history': opts.deferHistory = truthy(value); break;
        case 'default': opts.def = str(value); break;
        case 'label': { const fn = L.toFn(value); opts.label = key => str(L.apply(fn, [key])); break; }
        case 'annotate': { const fn = L.toFn(value); opts.annotate = key => str(L.apply(fn, [key])); break; }
        case 'on-select': { const fn = L.toFn(value); opts.onSelect = (key, text) => { L.apply(fn, [key ?? false, text]); }; break; }
        case 'on-exit': onExit = L.toFn(value); break;
        case 'incremental': opts.incrementalRank = truthy(value); break;
        case 'order': {
          opts.keepOrder = value === intern('unfiltered');
          opts.listOrder = value === intern('source');
          break;
        }
        default: return signal('user-error', 'Unknown completion option', entry.car);
      }
    }
    const history = includeHistory && opts.kind ? Ed.historyFor(opts.kind) : undefined;
    const candidates = history?.length ? history.concat(choices) : choices;
    const reading = Ed.readMini(str(prompt), L.absent(initial) ? '' : str(initial), () => candidates, opts), exited = onExit;
    return exited ? reading.then(
      value => { L.apply(exited, [value]); return value; },
      error => { L.apply(exited, [false]); throw error; },
    ) : reading;
  });

/* A live table owns row identity and snapshots for the ranker. Producers own
   the rows, refresh policy, and I/O; no source is required by this reader. */
type LiveCompletionRow = [key: string, label: string, value: SchemeValue];
type LiveCompletionRows = LiveCompletionRow[];
type LiveCompletionGroup = [prefix: string, rows: LiveCompletionRows];
type LiveCompletionPatch = [group: number, rows: LiveCompletionRows, replace?: boolean];
blockingEditorPrimitive('%read-live-candidates', 'PROMPT HISTORY GROUPS SETUP OPTIONS',
  'Read from GROUPS, a vector of #(PREFIX ROWS), each row #(KEY LABEL VALUE). SETUP receives PUBLISH and STATUS, and returns a cleanup thunk. PUBLISH takes a vector of #(GROUP ROWS [REPLACE?]). OPTIONS: order, annotate (VALUE), on-select (VALUE or #f), on-change (INPUT QUERY GROUP EXACT?), normalize-query (QUERY GROUP). Return the selected VALUE.',
  async ([prompt, history, inputGroups, setup, options]) => {
    const owner = E.frame, frame = owner || E.implicit;
    const groups = (inputGroups as LiveCompletionGroup[]).map(([prefix]) => ({ prefix, keys: [] as string[] }));
    const rows = new Map<string, { row: LiveCompletionRow; group: number; exact?: string[] }>();
    let all: string[] | undefined;
    function store(group: number, batch: LiveCompletionRows, replace: boolean) {
      const state = groups[group], old = state.keys;
      if (replace) {
        if (old.length === batch.length && old.every((key, i) => key === batch[i][0])) return false;
        for (const key of old) rows.delete(key);
      }
      let next = replace ? [] as string[] : undefined;
      for (const row of batch) {
        if (rows.has(row[0])) continue;
        rows.set(row[0], { row, group });
        (next ??= old.slice()).push(row[0]);
      }
      if (!next) return false;
      state.keys = next;
      all = undefined;
      return true;
    }
    (inputGroups as LiveCompletionGroup[]).forEach(([, batch], i) => store(i, batch, false));
    const source = (input: string) => groups.findIndex(g => g.prefix && input.startsWith(g.prefix));
    const complete = (input: string) => {
      const exact = rows.get(input);
      if (exact) return exact.exact ??= [input];
      return groups[source(input)]?.keys ?? (all ??= groups.length === 1 ? groups[0].keys : groups.flatMap(g => g.keys));
    };
    const cancel: EdPromptCancel = { cancelled: false, onCancel: null };
    let cleanup: SchemeProcedure | undefined, normalize: SchemeProcedure | undefined, selected: string | null = null;
    const opts: EdMiniOpts = { kind: str(history), require: true, listOrder: true, incrementalRank: true, cancel,
      label: key => rows.get(key)!.row[1],
      group: groups.length > 1 ? key => rows.get(key)!.group : undefined,
      onExit: () => { if (cleanup) L.apply(cleanup, []); },
    };
    const active = () => (!owner || E.frames.includes(owner)) && frame.mini?.opts === opts && !frame.mini.done ? frame.mini : null;
    const query = (input: string, i: number) => i < 0 ? input : normalize
      ? str(L.apply(normalize, [input.slice(groups[i].prefix.length), i])) : input.slice(groups[i].prefix.length);
    opts.query = input => rows.has(input) ? '' : query(input, source(input));
    for (const entry of arr(options)) {
      if (!(entry instanceof L.Pair) || !(entry.car instanceof Sym)) return signal('wrong-type-argument', 'Expected a completion option pair', entry);
      const value = entry.cdr;
      switch (entry.car.name) {
        case 'order': opts.keepOrder = value === intern('unfiltered'); opts.listOrder = !opts.keepOrder; break;
        case 'normalize-query': normalize = L.toFn(value); break;
        case 'annotate': { const fn = L.toFn(value); opts.annotate = key => str(L.apply(fn, [rows.get(key)!.row[2]])); break; }
        case 'on-select': {
          const fn = L.toFn(value);
          opts.onSelect = key => {
            if (key === selected) return;
            selected = key;
            L.apply(fn, [key === null ? false : rows.get(key)?.row[2] ?? false]);
          };
          break;
        }
        case 'on-change': {
          const fn = L.toFn(value);
          opts.onChange = input => { const i = source(input); L.apply(fn, [input, query(input, i), i, rows.has(input)]); };
          break;
        }
        default: return signal('user-error', 'Unknown live completion option', entry.car);
      }
    }
    const publish = ([patches]: SchemeValue[]) => {
      if (!active()) return false;
      let changed = false;
      for (const [i, batch, replace] of patches as LiveCompletionPatch[]) changed = store(i, batch, !!replace) || changed;
      if (changed) Ed.withFrame(frame, Ed.refreshMini);
      return false;
    };
    const status = ([text]: SchemeValue[]) => {
      const m = active();
      if (m) { m.status = text === false ? undefined : ` [${str(text)}]`; Ed.scheduleRender(); }
      return false;
    };
    const answer = Ed.readMini(str(prompt), '', complete, opts);
    try {
      if (active() && !L.absent(setup)) {
        const stop = L.apply(L.toFn(setup), [publish, status]);
        if (!L.absent(stop)) cleanup = L.toFn(stop);
      }
    } catch (error) {
      cancel.onCancel?.();
      await answer.catch(() => {});
      throw error;
    }
    return rows.get(await answer)?.row[2] ?? false;
  });

blockingEditorPrimitive('y-or-n-p', 'PROMPT', 'Read a single y or n in the frame and return a boolean. C-g quits.',
  ([prompt]) => Ed.yesOrNo(str(prompt)));

blockingEditorPrimitive('local-process-run', 'ARGV [INPUT [OUTPUT-FILE]]',
  'Run literal ARGV with no shell in standalone desktop Edwin. INPUT is UTF-8 or #f for EOF. Return a vector of status symbol, exit code or #f, UTF-8 stdout, stderr and an error string. With OUTPUT-FILE, save raw stdout only on success; the destination must not exist.',
  async ([argv, input, file]) => {
    if (!host.runProgram || Ed.sync?.started || Ed.proc.replaying())
      return signal('user-error', 'Local processes require standalone desktop Edwin');
    const [program, ...args] = arr(argv).map(str);
    if (!program) return signal('user-error', 'ARGV must name a program');
    const r = await host.runProgram(program, args, L.absent(input) ? null : str(input), 120_000,
      undefined, undefined, L.absent(file) ? undefined : str(file));
    return r.stdoutTruncated
      ? [intern('error'), r.code ?? false, '', r.stderr, 'Process output was truncated']
      : [intern(r.status), r.code ?? false, r.stdout, r.stderr, r.error ?? ''];
  });
D('run-with-timer', 'SECS REPEAT FUNCTION &rest ARGS', 'Call FUNCTION between commands after SECS seconds. A positive REPEAT schedules another call after that many seconds.', ([s, rep, f, ...a]) => {
  const id = Symbol('timer');
  const invoke = () => L.apply(f, a);
  const due = () => Ed.deferCommand(deliver);
  const deliver = () => {
    if (!E.timers.has(id)) return; // cancelled after the timeout, before the command finished
    if (Ed.runTimer(invoke) && typeof rep === 'number' && rep > 0 && E.timers.has(id))
      E.timers.set(id, setTimeout(due, rep * 1000));
    else E.timers.delete(id);
  };
  E.timers.set(id, setTimeout(due, num(s) * 1000));
  return { __print: () => '#<timer>', id };
});
/* What run-with-timer gives Scheme. */
interface PrimsTimer { __print(): string; id: symbol }
D('cancel-timer', 'TIMER', 'Stop TIMER.', ([t]) => {
  const id = t && (t as PrimsTimer).id, h = E.timers.get(id);
  if (h !== undefined) { clearTimeout(h); E.timers.delete(id); }
  return false;
});

/* ---------- incremental search and minibuffer commands ---------- */
CMD('exit-minibuffer', '', '', 'Accept the highlighted candidate, or the input when none is highlighted (RET).', () => { Ed.exitMini(false); return false; });
CMD('exit-minibuffer-input', '', '', 'Accept the input exactly as typed, ignoring the candidates (M-RET).', () => { Ed.exitMini(true); return false; });
CMD('minibuffer-next', 'p', 'n', 'Highlight the next candidate (C-n, <down>).', ([n]) => { Ed.miniMove(optNum(n, 1)); return false; });
CMD('minibuffer-previous', 'p', 'n', 'Highlight the previous candidate (C-p, <up>). Above the first comes the input itself.', ([n]) => { Ed.miniMove(-optNum(n, 1)); return false; });
CMD('minibuffer-first', '', '', 'Highlight the first candidate.', () => { if (E.mini) E.mini.index = 0; return false; });
CMD('minibuffer-last', '', '', 'Highlight the last candidate.', () => { if (E.mini) E.mini.index = Ed.miniCandidates().length - 1; return false; });
CMD('minibuffer-scroll-down', '', '', 'Move the highlight a page down.', () => { Ed.miniMove(Math.max(1, (Number(L.get('vertico-count')) || 12) - 1), false); return false; });
CMD('minibuffer-scroll-up', '', '', 'Move the highlight a page up.', () => { Ed.miniMove(-Math.max(1, (Number(L.get('vertico-count')) || 12) - 1), false); return false; });
CMD('minibuffer-insert', '', '', 'Put the highlighted candidate in the input (TAB).', () => { Ed.miniInsert(); return false; });
L.defvar('vertico-count', 12, 'How many candidates the minibuffer lists at once.');
CMD('abort-minibuffers', '', '', 'Cancel the minibuffer.', () => { Ed.abortMini(); return false; });
CMD('minibuffer-complete', '', '', 'Put the highlighted candidate in the input, or complete the common prefix.', () => { Ed.completeMini(); return false; });
CMD('previous-history-element', '', '', 'Recall the previous minibuffer input.', () => { Ed.historyMove(1); return false; });
CMD('next-history-element', '', '', 'Recall the next minibuffer input.', () => { Ed.historyMove(-1); return false; });

/* ---------- Lisp evaluation ---------- */
function evalText(text: string, file?: string) {
  for (const f of L.S.readAll(text, file)) { L.resetOps(); L.ev(f); }
}
D('scan-syntax', 'KIND POSITION DIRECTION', 'Scan from POSITION within the accessible part of the current buffer, without moving point. KIND is sexp, enclosing-list, list-entry, list, or defun-start (at or before POSITION in reverse). DIRECTION is 1 or -1. Return a position or #f.', ([kind, p, d]) => {
  const b = cur(), k = symName(kind, 'scan-syntax');
  if (k !== 'sexp' && k !== 'enclosing-list' && k !== 'list-entry' && k !== 'list' && k !== 'defun-start')
    return signal('wrong-type-argument', 'Unknown syntax scan kind', kind);
  if (typeof d !== 'number' || (d !== 1 && d !== -1)) return signal('wrong-type-argument', 'Scan direction must be 1 or -1', d);
  const at = pos(b, p);
  if (k === 'defun-start') {
    const defs = definitionRanges(b);
    if (defs) {
      const def = d > 0 ? defs.find(([s]) => s > at) : defs.findLast(([s]) => s <= at);
      return def ? def[0] + 1 : false;
    }
  }
  const found = k !== 'defun-start' && !Ed.isLisp(b) && Ed.modeChain(b.mode).includes('prog-mode')
    ? scanCodeSyntax(b, k, at, d) : Ed.scanSyntax(b, k, at, d);
  return found === null ? false : found + 1;
});
/* The non-tree expression fallback in a programming language: a bracketed group, a string, a word, or one
   punctuator. The Lisp scanner instead uses its dialect's quote prefixes and atom rules. */
const CODE_OPEN = '([{', CODE_CLOSE = ')]}', CODE_WORD = /[\p{ID_Continue}_]/u;
function insideScalar(t: EdText, at: number) {
  return (t.charCodeAt(at) & 0xfc00) === 0xdc00 && (t.charCodeAt(at - 1) & 0xfc00) === 0xd800;
}
function splitsCodeToken(t: EdText, cls: Uint8Array, at: number) {
  if (insideScalar(t, at) || cls[at - 1] === Ed.C.STR && cls[at] === Ed.C.STR) return true;
  const word = (p: number) => cls[p] === Ed.C.PLAIN && CODE_WORD.test(String.fromCodePoint(t.codePointAt(p)!));
  return word(at - (insideScalar(t, at - 1) ? 2 : 1)) && word(at);
}
function codeSexp(t: EdText, cls: Uint8Array, k: number, dir: 1 | -1, lo: number, hi: number) {
  const c = Ed.C, from = dir > 0 ? CODE_OPEN : CODE_CLOSE, to = dir > 0 ? CODE_CLOSE : CODE_OPEN;
  const inside = (p: number) => lo <= p && p < hi;
  const ch = t.charAt(k), bracket = from.indexOf(ch);
  if (cls[k] === c.STR) {
    do { k += dir; } while (inside(k) && cls[k] === c.STR);
  } else if (bracket >= 0) {
    const stack = [bracket];
    for (k += dir; inside(k); k += dir) {
      if (cls[k] !== c.PLAIN) continue;
      const x = t.charAt(k), a = from.indexOf(x), z = to.indexOf(x);
      if (a >= 0) stack.push(a);
      else if (z >= 0) {
        if (stack.pop() !== z) return null;
        if (!stack.length) return dir > 0 ? k + 1 : k;
      }
    }
    return null;
  } else if (to.includes(ch)) return null;
  else {
    /* A non-word is one scalar; a Python identifier can itself contain supplementary letters. */
    for (let first = true; inside(k); first = false) {
      const start = dir < 0 && k > lo && insideScalar(t, k) ? k - 1 : k;
      const cp = t.codePointAt(start)!;
      const word = cls[start] === c.PLAIN && CODE_WORD.test(String.fromCodePoint(cp));
      if (!first && !word) break;
      k = dir > 0 ? start + (cp > 0xffff ? 2 : 1) : start - 1;
      if (!word) break;
    }
  }
  return dir > 0 ? k : k + 1;
}
function scanCodeSyntax(b: EdBuffer, kind: 'sexp' | 'enclosing-list' | 'list-entry' | 'list', p: number, dir: 1 | -1) {
  const t = b.rope, lo = b.restriction?.s ?? 0, hi = b.restriction?.e ?? t.length;
  const [line, open, close] = arr(L.call('comment-syntax', [])).map(c => typeof c === 'string' ? c : null);
  const cls = Ed.codeLexOf(b, line ?? null, open ?? null, close ?? null), C = Ed.C;
  let k = dir > 0 ? p : p - 1;
  if (kind !== 'sexp') {
    const entered = dir > 0 ? CODE_OPEN : CODE_CLOSE, exited = dir > 0 ? CODE_CLOSE : CODE_OPEN;
    const stack: number[] = [];
    for (; lo <= k && k < hi; k += dir) {
      if (cls[k] !== C.PLAIN) continue;
      const ch = t.charAt(k), a = entered.indexOf(ch), z = exited.indexOf(ch);
      if (a >= 0) {
        if (kind === 'list') return codeSexp(t, cls, k, dir, lo, hi);
        if (kind === 'list-entry') return dir > 0 ? k + 1 : k;
        stack.push(a);
      } else if (z >= 0) {
        if (!stack.length) return kind !== 'enclosing-list' ? null : dir > 0 ? k + 1 : k;
        if (stack.pop() !== z) return null;
      }
    }
    return null;
  }
  while (lo <= k && k < hi && (cls[k] === C.CMT || (cls[k] === C.PLAIN && /\s/u.test(t.charAt(k))))) k += dir;
  if (k < lo || k >= hi) return null;
  // An unanchored parent isn't the next expression, and a lone root is ambiguous.
  // Leave strings to the lexer: a grammar may offer just a quote as a named node.
  const ranges = Ed.host.syntax && cls[k] !== C.STR ? Ed.syntax?.nodes(b, k, k + 1) : null;
  if (ranges && !(ranges.length === 1 && ranges[0][0] === 0 && ranges[0][1] === t.length)) {
    for (const [s, e] of ranges) {
      if (s < lo || e > hi) continue;
      if (dir > 0 && s === k && e > k) return e;
      if (dir < 0 && e === k + 1 && s <= k) return s;
    }
  }
  const q = codeSexp(t, cls, k, dir, lo, hi);
  if (q === null || q < lo || q > hi) return null;
  // A restriction is not a token boundary: don't transpose half a word or string.
  const start = dir > 0 ? k : q, end = dir > 0 ? q : k + 1;
  return start === lo && lo > 0 && splitsCodeToken(t, cls, lo) ||
    end === hi && hi < t.length && splitsCodeToken(t, cls, hi) ? null : q;
}
/* Without useful tags, a Python defun is a def (including async def) or class suite. Find its end at the last
   code line before the next statement at its indentation or less. A comment, triple-quoted string or
   continuation cannot introduce a new definition or dedent an enclosing suite. */
function pythonDefuns(b: EdBuffer) {
  const t = b.rope, hi = t.length, cls = Ed.codeLexOf(b, '#', null, null);
  const defs: { s: number; e: number; indent: number }[] = [], stack: typeof defs = [];
  let depth = 0, continued = false, prevEnd = 0;
  for (let ls = 0; ls < hi;) {
    const le = Math.min(hi, Ed.eol(t, ls)), end = le < hi ? le + 1 : le;
    let p = ls;
    while (p < le && /[ \t\r]/.test(t.charAt(p))) p++;
    const string = ls > 0 && cls[ls - 1] === Ed.C.STR;
    if (p < le && cls[p] !== Ed.C.CMT && !string && depth === 0 && !continued) {
      const indent = Ed.column(t, p);
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop()!.e = prevEnd;
      if (cls[p] === Ed.C.PLAIN && /^(?:(?:async[ \t]+)?def|class)[ \t]+\S/.test(t.slice(p, Math.min(le, p + 64)))) {
        const def = { s: ls, e: end, indent };
        defs.push(def); stack.push(def);
      }
    }
    let last = '';
    for (let i = p; i < le; i++) {
      if (cls[i] === Ed.C.CMT) break;
      if (cls[i] === Ed.C.STR) { last = '"'; continue; }
      const c = t.charAt(i);
      if (CODE_OPEN.includes(c)) depth++;
      else if (depth && CODE_CLOSE.includes(c)) depth--;
      if (!/[ \t\r]/.test(c)) last = c;
    }
    continued = last === '\\';
    if (last || string) prevEnd = end;
    ls = end;
  }
  for (const def of stack) def.e = prevEnd;
  return defs;
}
/* Grammar ranges are authoritative where present; Python can also find real headers/suites from its lexer. */
function definitionRanges(b: EdBuffer): [number, number][] | null {
  if (Ed.isLisp(b)) return null;
  const t = b.rope, lo = b.restriction?.s ?? 0, hi = b.restriction?.e ?? t.length;
  const tagged = Ed.syntax?.definitions(b);
  const ranges: [number, number][] = [];
  if (tagged?.length) {
    for (const [s, e] of tagged) {
      if (s < lo || e > hi) continue;
      const ls = Ed.bol(t, s), le = Ed.eol(t, e);
      ranges.push([ls >= lo && /^[ \t]*$/.test(t.slice(ls, s)) ? ls : s,
        le < hi && /^[ \t\r]*$/.test(t.slice(e, le)) ? le + 1 : e]);
    }
  } else if (b.mode === 'python-mode') {
    for (const { s, e } of pythonDefuns(b)) if (s >= lo && e <= hi) ranges.push([s, e]);
  } else if (!tagged) return null;
  return ranges;
}
D('syntax-definition-ranges', '', 'Vector of accessible language definition extents in source order, or #f to use structural Lisp forms.', () => {
  const spans = definitionRanges(cur());
  if (!spans) return false;
  for (const span of spans) { span[0]++; span[1]++; }
  return spans;
});
CMD('lisp-indent-line', '*', '', 'Indent the current line as Lisp code.', () => { Ed.indentLine(cur()); return false; });
L.defvar('tab-always-indent', intern('complete'), "TAB indents; 'complete also completes the word at point once the line is indented, as corfu does on the desktop.");
L.defvar('indent-tabs-mode', true, 'Non-#f: TAB in a text buffer inserts a tab character; #f: spaces up to the next tab-width stop.');
L.defvar('tab-width', 8, 'Columns between tab stops for the spaces TAB inserts when indent-tabs-mode is #f.');
CMD('indent-for-tab-command', '*', '', 'Expand a snippet key before point; else indent the line by its language rules. When it is already indented, or elsewhere after a word, complete the word (TAB).', () => {
  const b = cur();
  if (b.minibuf) return L.call('minibuffer-complete', []);
  const complete = L.get('tab-always-indent') === intern('complete');
  /* yasnippet binds TAB itself, whatever tab-always-indent says. */
  const snippet = globalThis.Yas?.keyAt(b);
  if (snippet) return Ed.callWithEditorIO(intern('snippet--expand-key'), snippet);
  const ver = b.ver, pt = b.pt, t = b.rope, ls = Ed.bol(t, pt);
  const blanks = b.excerpt ? t.slice(ls, EvilCore.firstNonBlank(t, ls)) : null;
  /* A TAB right after a TAB that indented this line and opened no completion, with no edit between: a Python
     statement's line goes a level down (Ed.syntax.indent's 'cycle'). */
  const again = E.lastCommand === intern('indent-for-tab-command') && b._tab?.ver === ver && b._tab.ls === ls;
  b._tab = undefined;
  /* A line the tree's rules indent is like a Lisp one: TAB indents it, then completes, and inserts no tab. */
  const rules = Ed.isLisp(b) || (Ed.syntax?.indent(b, b.pt, b.pt, true, again ? 'cycle' : undefined) ?? 0) > 0;
  if (Ed.isLisp(b)) Ed.indentLine(b);
  else if (rules) b._tab = { ver: b.ver, ls: Ed.bol(b.rope, b.pt) };
  if (Ed.changedSince(b, ver) || b.pt !== pt ||
      (blanks !== null && blanks !== t.slice(ls, EvilCore.firstNonBlank(t, ls)))) return false;
  /* tab-to-tab-stop: a tab, or with indent-tabs-mode #f spaces to the next tab-width column. */
  const tab = () => {
    if (rules) return false;
    const tw = Math.max(1, Math.floor(Number(L.get('tab-width'))) || 8);
    if (truthy(L.get('indent-tabs-mode'))) Ed.insertText(b, '\t');
    else { const col = Ed.column(b.rope, b.pt); Ed.insertText(b, ' '.repeat(tw - (col % tw))); }
    return false;
  };
  /* a promise while a language server is asked: TAB waits for it, as C-SPC does, and when neither it nor the
     words had anything, and nothing changed meanwhile, goes on as with no completion */
  const done = complete && globalThis.Complete ? globalThis.Complete.atPoint(b) : false;
  if (done === true) { b._tab = undefined; return false; }
  if (!done) return tab();
  const tabbed = b._tab;
  b._tab = undefined;
  return done.then(shown => {
    if (shown || cur() !== b || Ed.changedSince(b, ver) || b.pt !== pt) return false;
    b._tab = tabbed;
    return tab();
  });
});
D('syntax-indentation', 'START END ENGINE', 'Leading-whitespace proposals #(START END TEXT) for lines in the accessible range. ENGINE is lisp or tree; #f when no tree rules are available. Does not move point or edit.', ([s, e, engine]) => {
  const b = cur(), [a, z] = orderedPositions(b, s, e), last = Math.max(a, z - 1);
  const t = b.rope, lo = b.restriction?.s ?? 0, hi = b.restriction?.e ?? t.length;
  const proposal = (p: number, q: number, text: string) => {
    if (p < lo || q > hi) return signal('user-error', 'Indentation margin extends beyond the accessible region');
    return [p + 1, q + 1, text];
  };
  if (engine === intern('lisp')) return Ed.lispIndentEdits(b, a, last).map(([p, q, text]) => proposal(p, q, text));
  if (engine !== intern('tree')) return signal('wrong-type-argument', 'expected lisp or tree indentation', engine);
  const rows = Ed.syntax?.indents(b, a, last, undefined, true);
  if (!rows) return false;
  const proposals: SchemeValue[] = [];
  for (let i = 0; i < rows.starts.length; i++) {
    const text = rows.want[i], p = rows.starts[i];
    if (text === null) continue;
    let q = p;
    while (t.charCodeAt(q) === 32 || t.charCodeAt(q) === 9) q++;
    if (q < Ed.physicalContentEnd(t, Ed.eol(t, p))) {
      if (p >= lo && q <= hi) proposals.push(proposal(p, q, text));
      else if (t.slice(p, q) !== text) proposal(p, q, text);
    }
  }
  return proposals;
});
D('check-edit-line-range!', 'START LAST [EXACT?]', 'Require full natural lines or, with EXACT?, the exact half-open span to fit in one excerpt-list occurrence. In other buffers only validate the bounds.', ([start, last, exact]) => {
  const b = cur(), requested = orderedPositions(b, start, last), [s, e] = requested;
  Ed.resolveListLineRange(b, truthy(exact) ? (_t, offset) => [s + offset, e + offset] :
    (t, offset) => [Ed.bol(t, s + offset), Ed.physicalContentEnd(t, Ed.eol(t, e + offset))], requested);
  return false;
});

/* ---------- procedure inspection ---------- */
function procedureInfo(designator: SchemeValue) {
  const f = L.fnOrNull(designator);
  if (!f) return false;
  const arity = f.arity ?? 0;
  const module = f.nativeModule ? [f.nativeModule, arity, f.rest ? false : arity + (f.optional ?? 0)] : false;
  const advice = Ed.adviceOf(L.cmdName(designator)).map(a => [intern(a.how), a.name ? intern(a.name) : a.fn]);
  return [f, f.params ?? false, f.where ? intern(f.where) : false, module, advice, f.props ? [...f.props] : []];
}
const inspectProcedure = D<SchemeProcedure>('call-with-procedure-info', 'DESIGNATOR RECEIVER', 'Call RECEIVER with #(PROCEDURE ARGUMENTS RUNTIME NATIVE ADVICE PROPERTIES), or #f for a non-procedure. NATIVE is #f or #(MODULE MIN MAX) with #f for an unbounded maximum. Advice and properties are vectors of pairs as two-element vectors. Fetch native documentation on demand, reusing the attached frame’s cache.', ([designator, receiver]) => {
  const f = L.fnOrNull(designator), pending = f && Ed.hooks.loadPrimitiveDocs?.(f);
  const deliver = () => L.apply(receiver, [procedureInfo(designator)]);
  // Host callers of help can await a pending read as before. Interactive
  // Scheme commands use the generator below and receive an ordinary value.
  return pending ? pending.then(deliver) : deliver();
});
inspectProcedure.gen = function* ([designator, receiver]) {
  const f = L.fnOrNull(designator);
  const pending = f && L.S.canSuspendHere() && Ed.hooks.loadPrimitiveDocs?.(f);
  if (pending) yield new L.S.Block(pending, 'procedure documentation');
  return yield* L.S.applyG(L.toFn(receiver), [procedureInfo(designator)]);
};

/* ---------- files ---------- */
/* Once attached, ordinary paths belong to the server. An explicit browser path or a relative
   path from a browser buffer keeps using its own store, even after the connection changes. */
const browserRoot = /^\/(?:browser|device)(?:\/|$)/;
function browserFilePath(name: string, b = cur()) {
  const files = host.asyncFiles;
  if (!files) return null;
  if (browserRoot.test(name)) return files.resolve(name);
  const dir = Ed.hooks.browserDirectory?.(b) ??
    (!b.shared && b.file && browserRoot.test(b.file) ? b.file.slice(0, b.file.lastIndexOf('/')) : undefined);
  if (name === '~' || name.startsWith('~/')) return dir || !Ed.sync?.ready ? files.resolve(name) : null;
  if (dir && !name.startsWith('/')) return files.resolve(`${dir}/${name}`);
  return dir || !Ed.sync?.ready ? files.resolve(name) : null;
}
Ed.browserFilePath = browserFilePath;
Ed.fileStoreLabel = b => {
  if (!host.asyncFiles) return '';
  if (b.shared) return 'Server';
  const path = b.file || Ed.hooks.browserDirectory?.(b);
  return path?.startsWith('/device/') || path === '/device' ? 'Device'
    : path && browserRoot.test(path) ? 'Browser files' : b.directory ? 'Server' : '';
};
const fileOf = (name: string) => host.asyncFiles?.resolve(name) ?? host.files?.resolve(name) ?? name;
const fileLabel = (f: string) => Ed.hooks.remoteFiles?.isPath(f) ? f
  : host.asyncFiles && browserRoot.test(f) ? host.asyncFiles.label(f) : host.files?.label(f) ?? f;
Ed.fileLabel = fileLabel;
/* A buffer visiting the same file under another name (a symbolic link): with host.files.truename, the buffer
   already open is the one visited, as Emacs's find-file-existing-other-name does. */
function sameFile(file: string) {
  if (!host.files || !host.files.truename) return null;
  const t = host.files.truename(file);
  return E.buffers.find(b => b.file && !b.shared && !Ed.hooks.remoteFiles?.isPath(b.file) && host.files!.truename(b.file) === t) || null;
}
function visit(name: string, display = true, background = false) {
  const remote = Ed.hooks.remoteFiles;
  if (remote?.isPath(name)) return remote.visit(name, display, background);
  /* In served mode files are edwind's buffers: the protocol client opens the replica (sync.ts). */
  const local = browserFilePath(name);
  if (local !== null) return visitLocal(local, display, undefined, background);
  return Ed.hooks.visit ? Ed.hooks.visit(name, display, background) : visitLocal(name, display, undefined, background);
}
function findLocalFile(name: string, listed = false) {
  const file = fileOf(name);
  return E.buffers.find(b => !b.shared && b.file === file) || (listed ? null : sameFile(file));
}
const visits = new WeakMap<EdWindow, object>();
Ed.beginFileVisit = (display, background) => {
  const window = display ? E.sel : null, frame = E.frame, origin = window?.buffer;
  const token = {};
  if (window) visits.set(window, token);
  return {
    origin,
    current: () => display && E.frame === frame && E.sel === window && (!background || !E.mini) &&
      (!window || (window.buffer === origin && visits.get(window) === token)),
  };
};
/* READ is supplied by layout restore: use the bounded host reader and never create missing files. */
function visitLocal(name: string, display: boolean, read: (file: string) => EdDecodedFile | EdLocalFileSnapshot | string | null, background?: boolean, coding?: EdFileCoding, listed?: boolean, checkedReal?: string): EdBuffer | null;
function visitLocal(name: string, display: boolean, read?: undefined, background?: boolean, coding?: EdFileCoding, listed?: boolean): EdBuffer | Promise<EdBuffer> | null;
function visitLocal(name: string, display: boolean, read?: (file: string) => EdDecodedFile | EdLocalFileSnapshot | string | null, background = false, coding?: EdFileCoding, listed = false, checkedReal?: string) {
  const file = fileOf(name), destination = Ed.beginFileVisit(display, background), { origin } = destination;
  function useExisting(b: EdBuffer, show: boolean) {
    if (show) {
      Ed.setWindowBuffer(b);
      const notice = Ed.fileNotice(b); if (notice) Ed.message(notice);
    }
    Ed.hooks.visited?.(b, file, false, show);
    return b;
  }
  function install(snapshot: string | EdDecodedFile | EdLocalDiskRead | EdLocalFileSnapshot | EdLocalMissingFileSnapshot | null,
    show: boolean, stamp: string | null | undefined, revision?: string | null) {
    const diskRevision = typeof snapshot === 'object' && snapshot && 'diskRevision' in snapshot ? snapshot.diskRevision : undefined;
    const content = snapshot && typeof snapshot === 'object' && !('rope' in snapshot || 'text' in snapshot) ? null : snapshot;
    const label = read || host.asyncFiles ? fileLabel(file) : name;
    const b = Ed.getBuffer(label) ? Ed.freshBuffer(label) : new Ed.Buffer(label);
    Ed.registerBuffer(b);
    b.file = file; b.mode = Ed.modeFor(name);
    if (host.asyncFiles) b.browserRevision = revision;
    if (typeof content === 'string' || content === null) {
      b.text = content ?? ''; Ed.clearUndo(b); Ed.markSaved(b);
    } else {
      Ed.installDiskFile(b, content);
      if (host.asyncFiles && revision === undefined && 'revision' in content && typeof content.revision === 'string') b.browserRevision = content.revision;
      if (coding && 'revision' in content && typeof content.revision === 'string')
        localReadCoding.set(b, { coding, revision: content.revision });
    }
    b.pt = 0;
    if (stamp !== undefined || diskRevision) noteDisk(b, stamp, diskRevision, checkedReal);
    if (E.booted) Ed.runHookSafely('buffer-list-update-hook', []);
    Ed.hooks.visited?.(b, file, true);
    if (show) {
      Ed.setWindowBuffer(b);
      if (content === null) Ed.message('(New file)');
      const notice = Ed.fileNotice(b); if (notice) Ed.message(notice);
    }
    runFileVisitHooks(b);
    return b;
  }
  const existing = findLocalFile(file, listed);
  if (existing) return useExisting(existing, display);
  const cannotRead = (e: unknown): never => signal('file-error', `Cannot read ${name}: ${e instanceof Error ? e.message : e}`);
  const files = host.files;
  const browser = host.asyncFiles;
  if (!read && browser) {
    const opened = browser.read(file).then(snapshot => {
      const show = destination.current(), old = findLocalFile(file);
      const content = snapshot ? { ...EdFileCodec.decode(snapshot.bytes, coding), revision: snapshot.revision }
        : file.startsWith('/browser/') ? shippedConfig(file.slice('/browser/'.length)) : null;
      const b = old ? useExisting(old, show) : install(content, show, undefined, snapshot?.revision ?? null);
      if (show && background && b !== origin) Ed.runHookSafely('window-configuration-change-hook', []);
      Ed.scheduleRender();
      return b;
    }).catch(cannotRead);
    if (!background) return opened;
    void opened.catch(e => { Ed.reportError(e); Ed.scheduleRender(); });
    return null;
  }
  if (!read && files?.readForVisit) {
    let snapshot: EdLocalFileSnapshot | EdLocalMissingFileSnapshot | null = null;
    const job = Ed.jobs.start({ name: `Read ${fileLabel(file)}`, owner: origin, foreground: display && !background, quiet: true }, async ctx => {
      try { snapshot = await files.readForVisit!(file, ctx.onCancel, coding); }
      catch (e) { ctx.throwIfCancelled(); cannotRead(e); }
      ctx.throwIfCancelled();
    });
    const openedFile = (display && !background ? Ed.jobs.wait(job) : job.promise).then(() => {
      const show = destination.current();
      // Another visit can have opened this file while the worker was busy. Use its live buffer.
      const opened = findLocalFile(file, listed);
      const stamp = !opened && looksAt(file) ? snapshot === null ? null : 'diskStamp' in snapshot ? snapshot.diskStamp : undefined : undefined;
      const b = opened ? useExisting(opened, show) : install(snapshot, show, stamp);
      if (show && background && b !== origin) {
        try { L.resetOps(); L.runHook('window-configuration-change-hook'); } catch (e) { Ed.reportError(e); }
      }
      Ed.scheduleRender();
      return b;
    });
    if (!background) return openedFile;
    void openedFile.catch(e => {
      if (job.state !== 'cancelled') { Ed.reportError(e); Ed.scheduleRender(); }
    });
    return null;
  }
  let content: EdDecodedFile | EdLocalDiskRead | EdLocalFileSnapshot | EdLocalMissingFileSnapshot | string | null, stamp: string | null | undefined;
  try {
    if (!read && files?.readWithRevision) content = files.readWithRevision(file, coding);
    else {
      if (!listed) stamp = diskStamp(file);
      content = read ? read(file) : files?.readDisk ? files.readDisk(file, coding)
        : Ed.Store.get(file) ?? (files ? null : shippedConfig(name));
    }
  } catch (e) { return cannotRead(e); }
  return read && content === null ? null : install(content, display, stamp);
}
Ed.openLocalFile = visitLocal;
Ed.findLocalFile = findLocalFile;
function runFileVisitHooks(b: EdBuffer) {
  if (b.directory || b.fileFormat?.binary) return;
  const save = E.current; E.current = b;
  try {
    try { L.resetOps(); turnOnVisitedMode(b); } catch (e) { Ed.reportError(e); }
    try { L.resetOps(); L.runHook('find-file-hook'); } catch (e) { Ed.reportError(e); }
  } finally { E.current = save; }
}
Ed.runFileVisitHooks = runFileVisitHooks;
Ed.visit = visit;
Ed.visitInBackground = name => Ed.visit(name, true, true);
/* The name visit takes for edwind's buffer ID. In a frame it is the id. The desktop program's visit sends a
   path under the notes directory to edwind and opens every other one itself (native/js/main.ts), so there a
   note goes by its path. */
Ed.servedName = id => { const notes = String(L.get('notes-directory') || ''); return host.files && notes && !/^(\/|~\/)/.test(id) ? notes.replace(/\/?$/, '/') + id : id; };
/* Where there are directories (dired.ts) the name is read as a path, completed from its directory, and a
   directory is shown as a listing; elsewhere the candidates are the recent files. */
const readStoredFileName = (prompt: string) => {
  const files = Ed.hooks.recentFiles ? Ed.hooks.recentFiles() : Ed.Store.list();
  return Ed.readMini(prompt, '', () => files, { kind: 'file', annotate: Ed.annotateFile, label: Stack.displayPath, listOrder: true });
};
const readFileName = (prompt: string) => Ed.hooks.readFileName?.(prompt) ?? readStoredFileName(prompt);
const readFileNameProc = D<SchemeProcedure>('read-file-name', 'PROMPT [FOR-VISIT?]', 'Read a path. For a visit, retain the authority of a selected entry.', () => cannotBlock('read-file-name'));
readFileNameProc.gen = function* ([arg, forVisit]) {
  if (!L.S.canSuspendHere()) return cannotBlock('read-file-name');
  const prompt = str(arg), plan = Ed.hooks.readFileName?.prepare(prompt);
  if (!plan) return (yield new L.S.Block(readStoredFileName(prompt), 'read-file-name')) as string;
  // The pending listing must not install a recursive prompt after the wait was interrupted.
  try {
    if (plan.initial) yield new L.S.Block(plan.initial, 'read-file-name');
    const text = (yield new L.S.Block(plan.read(), 'read-file-name')) as string;
    return forVisit === true && plan.selection?.() || text;
  } finally { plan.close(); }
};
function resolveVisitPath(name: string, background: boolean) {
  if (!name) return signal('user-error', 'No file name given');
  return Ed.hooks.findDirectory?.(name, undefined, background);
}
function schemeVisitTarget(target: EdFileTarget | undefined): SchemeValue {
  if (typeof target !== 'function') return target ?? false;
  const open: SchemeProcedure = () => {
    const result = target();
    return result instanceof Promise ? result.then(buffer => buffer ?? false) : result ?? false;
  };
  open.gen = function* (args) {
    const result = open(args);
    return result instanceof Promise && L.S.canSuspendHere() ? (yield new L.S.Block(result, 'visit-file')) as SchemeValue : result;
  };
  return open;
}
D('%resolve-visit-path', 'PATH BACKGROUND', 'Resolve PATH on the current file backend. Return Dired arguments, an alternate visit procedure, #f, or (pending . PROMISE) of one of these.', ([name, background]) => {
  const r = typeof name === 'string' ? resolveVisitPath(name, truthy(background)) : Ed.hooks.selectedFileTarget?.(name);
  // A queued Scheme continuation might not be running when the lookup fails.
  if (r instanceof Promise) {
    const pending = r.then(schemeVisitTarget);
    void pending.catch(() => {});
    return new L.Pair(intern('pending'), pending);
  }
  return schemeVisitTarget(r);
});
const visitFile = D<SchemeProcedure>('visit-file', 'FILE [BACKGROUND]', 'Visit FILE without testing for a directory. With BACKGROUND, leave input available while opening it.', ([name, background]) =>
  Ed.visit(str(name), true, truthy(background)));
visitFile.gen = function* (args) {
  const result = visitFile(args);
  return result instanceof Promise && L.S.canSuspendHere() ? (yield new L.S.Block(result, 'visit-file')) as SchemeValue : result;
};
const fileCodings: EdFileCoding[] = ['utf-8', 'utf-8-bom', 'utf-16le', 'utf-16be', 'latin-1'];
const readCoding = () => Ed.readMini('Coding system: ', '', () => fileCodings);
function fileCoding(value: SchemeValue): EdFileCoding {
  const name = value instanceof Sym ? value.name : str(value);
  const coding = fileCodings.find(c => c === name.toLowerCase());
  if (!coding) return signal('user-error', `Unknown file coding system: ${name}`);
  return coding;
}
// An explicit read override describes an observed disk revision, not the next save.
const localReadCoding = new WeakMap<EdBuffer, EdReadCoding>();
function revertFile(b: EdBuffer, coding?: EdFileCoding) {
  if (b.excerptList || Ed.listLanguageDisplay(b)) return signal('user-error', 'Visit the source to revert its file');
  if (b.shared && Ed.hooks.revertShared) return Ed.hooks.revertShared(b, coding) as SchemeValue | Promise<unknown>;
  const name = b.file;
  if (!name) return signal('user-error', 'E32: No file name');
  if (Ed.hooks.remoteFiles?.isPath(name)) return Ed.hooks.remoteFiles.revert(b, coding);
  if (host.asyncFiles) return revertBrowserFile(b, name, coding);
  let stamp: string | null | undefined, diskRevision: EdDiskFileRevision | undefined;
  try {
    const files = host.files, known = localReadCoding.get(b);
    const snapshot = files?.readWithRevision?.(name, coding, known);
    if (!snapshot) stamp = diskStamp(name);
    if (snapshot || files?.readDisk) {
      const disk = snapshot ?? files!.readDisk!(name, coding, known);
      if (!disk || !('text' in disk)) return signal('file-error', `No such file: ${name}`);
      if (snapshot && 'text' in snapshot) diskRevision = snapshot.diskRevision;
      Ed.installDiskFile(b, disk);
      if (coding && disk.revision !== undefined) localReadCoding.set(b, { coding, revision: disk.revision });
      else if (disk.revision !== known?.revision) localReadCoding.delete(b);
    } else {
      if (coding && coding !== 'utf-8') return signal('user-error', 'This host stores files as Unicode text, not disk bytes');
      Ed.resetLocalText(b, new globalThis.Rope(Ed.Store.get(name) ?? '')); Ed.markSaved(b);
    }
  } catch (e) {
    if (e instanceof L.SchemeError) throw e;
    return signal('file-error', `Cannot read ${name}: ${e && e.message ? e.message : e}`);
  }
  noteDisk(b, stamp, diskRevision);
  b.fileCodingVersion = undefined; b.marks = {};
  Ed.message(Ed.fileNotice(b) ?? `"${name}" reloaded`); return false;
}
async function revertBrowserFile(b: EdBuffer, name: string, coding?: EdFileCoding) {
  try {
    const snapshot = await host.asyncFiles!.read(name);
    if (!snapshot) return signal('file-error', `No such file: ${name}`);
    const known = localReadCoding.get(b);
    Ed.installDiskFile(b, EdFileCodec.decode(snapshot.bytes, coding ?? (known?.revision === snapshot.revision ? known?.coding : undefined)));
    b.browserRevision = snapshot.revision;
    if (coding) localReadCoding.set(b, { coding, revision: snapshot.revision });
    else if (known?.revision !== snapshot.revision) localReadCoding.delete(b);
    b.fileCodingVersion = undefined; b.marks = {};
    await globalThis.EdBrowserRecovery?.discard(b);
    Ed.message(Ed.fileNotice(b) ?? `"${fileLabel(name)}" reloaded`);
    return false;
  } catch (e) {
    if (e instanceof L.SchemeError) throw e;
    return signal('file-error', `Cannot read ${fileLabel(name)}: ${Ed.errorText(e)}`);
  }
}
CMD('revert-buffer', '', '', 'Reload the current buffer from disk, dropping changes.', () => revertFile(cur()));
CMD('revert-buffer-with-coding-system', async () => [await readCoding()], 'CODING', 'Reload the current file using CODING, dropping changes.', ([c]) => revertFile(cur(), fileCoding(c)));
CMD('set-buffer-file-coding-system', async () => [await readCoding()], 'CODING', 'Set the encoding used on the next save.', ([c]) => {
  const b = cur(), coding = fileCoding(c);
  if (!b.file) return signal('user-error', 'Not visiting a file');
  if (b.fileFormat?.binary) return signal('buffer-read-only', b);
  if (b.shared && Ed.hooks.setSharedFileCoding) return Ed.hooks.setSharedFileCoding(b, coding) as SchemeValue | Promise<unknown>;
  if (!host.asyncFiles && !host.files?.readDisk && !Ed.hooks.remoteFiles?.isPath(b.file) && coding !== 'utf-8')
    return signal('user-error', 'This host stores files as Unicode text, not disk bytes');
  const format = EdFileCodec.withCoding(b.fileFormat, coding);
  if (b.fileFormat?.encoding !== format.encoding || b.fileFormat?.bom !== format.bom) {
    if (!b.modified) b.fileCodingVersion = b.ver;
    b.fileFormat = format; b.modified = true; Ed.scheduleRender();
    globalThis.EdBrowserRecovery?.queue(b);
  }
  return false;
});
/* A served frame's visit of a note answers with a promise (sync.ts), which frame Scheme cannot wait on: point is
   placed here, once the buffer is there, and the command that called this waits on the promise it returns.
   A line or column too big for a number (a bignum) is clamped like any other past the end. */
const whole = (x: SchemeValue) => (typeof x === 'bigint' ? Number(x) : num(x));
function locationPlacement(l: SchemeValue, c: SchemeValue, u: SchemeValue) {
  const line = whole(l), col = L.absent(c) || c === false ? 1 : whole(c);
  const unit = L.absent(u) || u === false ? null : symName(u, 'visit-location');
  if (unit !== null && unit !== 'screen' && unit !== 'utf-16' && unit !== 'byte') signal('wrong-type-argument', 'visit-location: the unit is not screen, utf-16 or byte:', u);
  return (b: unknown) => {
    if (!(b instanceof Ed.Buffer)) return false;
    /* The empty line after a final newline is no line of the file. */
    const t = b.rope, ls = Ed.lastLineStart(t), last = Ed.lineNo(t, ls) - (ls > 0 && ls === t.length ? 1 : 0);
    const s = Ed.lineStartOf(t, Math.min(Math.max(1, line), last)), e = Ed.eol(t, s);
    const pair = (p: number) => (t.charCodeAt(p) & 0xfc00) === 0xd800 && p + 1 < e && (t.charCodeAt(p + 1) & 0xfc00) === 0xdc00;
    let p = s;
    if (unit === 'utf-16') {
      p = Math.min(e, s + col - 1);
      if (p > s && pair(p - 1)) p--;
    } else if (unit === 'screen' || unit === 'byte') {
      /* Past each character whose cells (or bytes) end at or before COLUMN - 1 (from 0), so a zero-width one
         too; a byte column inside a multi-byte character is that character. */
      const cells = (cp: number, c: number) => (cp === 9 ? ((c + 8) & ~7) - c : Ed.display ? Ed.display.charWidth(cp) : 1);
      const bytes = (cp: number) => (cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4);
      for (let c = 0; p < e;) {
        const two = pair(p), cp = two ? (t.charCodeAt(p) - 0xd800) * 0x400 + t.charCodeAt(p + 1) - 0xdc00 + 0x10000 : t.charCodeAt(p);
        const w = unit === 'byte' ? bytes(cp) : cells(cp, c);
        if (c + w > col - 1) break;
        c += w; p += two ? 2 : 1;
      }
    } else {
      /* Characters, not UTF-16 units: a surrogate pair is one step. */
      for (let k = 1; k < col && p < e; k++) p += pair(p) ? 2 : 1;
    }
    b.pt = p;
    return b;
  };
}
D('visit-buffer-location', 'BUFFER LINE &optional COLUMN UNIT', 'Visit a location in an already live, widened buffer. Same coordinates as visit-location; never resolves a filename or opens a file.', (args) => {
  const [b, l, c, u] = args;
  const positive = (v: SchemeValue) => typeof v === 'bigint' ? v > 0n : typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
  if (args.length < 2 || args.length > 4) return signal('wrong-number-of-arguments', 'visit-buffer-location', args.length);
  if (!positive(l) || !(c === undefined || c === false || positive(c))) return signal('args-out-of-range', 'Expected a positive line and optional positive column');
  if (!(b instanceof Ed.Buffer) || !Ed.bufferLive(b) || b.minibuf || b.restriction || E.mini)
    return signal('user-error', 'Visit requires a live, widened buffer and an ordinary window');
  const place = locationPlacement(l, c, u);
  Ed.setWindowBuffer(b);
  return place(b);
});
D('visit-location', 'FILENAME LINE &optional COLUMN UNIT', 'Visit FILENAME and put point on LINE at COLUMN (both from 1, the line start when COLUMN is absent), each clamped to the text. COLUMN counts characters, or with UNIT screen display columns (a tab to the next multiple of 8, a wide character 2, as gcc counts), with UNIT utf-16 UTF-16 units (as tsc counts), with UNIT byte UTF-8 bytes (as nix counts). Gives the buffer, or #f when the visit failed.', ([n, l, c, u]) => {
  const place = locationPlacement(l, c, u);
  const name = str(n), r = resolveVisitPath(name, false);
  const finish = (target: Awaited<typeof r>) => Array.isArray(target)
    ? Ed.callWithEditorIO(intern('dired-show'), target) : target ? target() ?? false : visit(name, true);
  if (r instanceof Promise) return r.then(finish).then(place);
  const b = finish(r);
  return b instanceof Promise ? b.then(place) : place(b);
});
/* Whether a location's file is gone, asked before it is visited so that a step to it is refused with no buffer
   made. A file edwind or SSH opens is not asked: its existence is not known synchronously on this machine.
   Elsewhere the desktop program asks its file system, a page its store. */
D('location-missing?', 'FILENAME', 'True when FILENAME is known to be absent; #f for files opened by edwind or SSH.', ([n]) => {
  const name = str(n);
  if (Ed.hooks.remoteFiles?.isPath(name)) return false;
  if (host.asyncFiles) return false; // The browser host, like a remote one, can only check asynchronously.
  if (Ed.hooks.visit && (!host.files || (Ed.hooks.servedPath && Ed.hooks.servedPath(name)))) return false;
  return bool(host.files ? !host.files.exists(name) : Ed.Store.get(name) === null);
});
L.defvar('require-final-newline', false, 'When true, saving a file adds a newline at its end if it has none (the terminal program sets it, as Vim does).');
const utf8File: EdFileFormat = { encoding: 'utf-8', bom: false, eol: 'lf', binary: false };
async function writeBrowserBytes(name: string, text: string, format = utf8File) {
  try { return await host.asyncFiles!.write(name, EdFileCodec.encode(text, format)); }
  catch (e) { return signal('file-error', `Cannot write ${fileLabel(name)}: ${Ed.errorText(e)}`); }
}
/* The server owns the target of an attached browser's save-as, and acknowledges
   the save only after receiving the target buffer's edits. */
async function writeServerFile(source: EdBuffer, name: string, text: string, visit: boolean) {
  const ver = source.ver, destination = Ed.beginFileVisit(visit, false);
  const reply = await Ed.sync.call({ cmd: 'fs-stat', args: [{ path: name }] });
  if (reply.error) return signal('file-error', reply.error.report);
  const stat = reply.value;
  const id = stat && typeof stat === 'object' && 'id' in stat && typeof stat.id === 'string' ? stat.id : name;
  const target = await Ed.sync.open(id, { create: true });
  if (!target || target.readOnly || (target !== source && target.modified))
    return signal('file-error', `Cannot write ${name}: the server buffer is unavailable, read-only or modified`);
  if (target !== source && target.text !== text) Ed.replaceText(target, 0, target.rope.length, text);
  if (await Ed.sync.waitForQueuedEdits(target) !== true) return signal('file-error', `Cannot write ${name}: server edits could not be sent`);
  const saved = await Ed.sync.save(target);
  if (saved.error) return signal('file-error', saved.error.report);
  if (visit && !source.shared && !source.file && source.ver === ver) {
    Ed.markSaved(source);
    await globalThis.EdBrowserRecovery?.discard(source);
  }
  if (destination.current()) Ed.setWindowBuffer(target);
  Ed.message(`Wrote ${name} [Server]`);
  return false;
}
async function writeBrowserFile(b: EdBuffer, name: string) {
  if (b.file === name && b.browserRevision !== undefined) {
    const disk = await host.asyncFiles!.entry(name);
    const revision = disk?.revision ?? (disk && (await host.asyncFiles!.read(name))?.revision) ?? null;
    if (revision !== b.browserRevision && !await yesOrNo(`${fileLabel(name)} changed since it was read. Overwrite it?`, undefined, true))
      return signal('file-error', `${fileLabel(name)} was not saved`);
  }
  const ver = b.ver, format = b.fileFormat;
  const revision = await writeBrowserBytes(name, b.text, format);
  if (E.buffers.includes(b)) {
    if (b.shared) { await visitLocal(name, true); }
    else {
      b.file = name; b.browserRevision = revision;
      if (b.ver === ver && b.fileFormat === format) {
        Ed.markSaved(b); b.fileCodingVersion = undefined;
        await globalThis.EdBrowserRecovery?.discard(b);
      }
      localReadCoding.delete(b);
      Ed.hooks.wrote?.(b, name);
    }
  }
  Ed.message(`Wrote ${fileLabel(name)} [${name.startsWith('/device/') ? 'Device' : 'Browser files'}]`);
  return false;
}
const refuseExcerptWrite = () => signal('user-error', 'An excerpt cannot visit or write a file; use save-buffer to save its source');
const refusePrivateListSave = () => signal('user-error', 'Finish the excerpt edit command before saving or writing files');
type LocalSavePermit = { files: EdHostFiles; revision: EdWritableDiskRevision };
type ProjectedSave = { permit?: LocalSavePermit; validate: () => void };
const fileHostError = (e: unknown) =>
  e !== null && typeof e === 'object' && 'message' in e && typeof e.message === 'string' ? e.message : String(e);
function checkedWriteError(file: string, error: unknown): never {
  const committed = error && typeof error === 'object' && 'published' in error && error.published === true;
  return signal('file-error', `${committed ? file : 'Cannot write ' + file}: ${fileHostError(error)}`);
}
function checkedDiskState(files: EdHostFiles, name: string) {
  let now: EdDiskRevision;
  try { now = files.diskState!(name); }
  catch (e) { return signal('file-error', `Cannot verify ${name}: ${fileHostError(e)}`); }
  if (now.kind === 'other') return signal('file-error', `${name}: directory entry is not a regular file; not saved`);
  return now;
}
function sameDiskLocation(a: EdWritableDiskRevision, b: EdWritableDiskRevision) {
  return a.parent === b.parent && (a.kind === 'file' ? a.location : a.parent) === (b.kind === 'file' ? b.location : b.parent);
}
function sameDiskRevision(a: EdWritableDiskRevision, b: EdWritableDiskRevision) {
  return sameDiskLocation(a, b) && (a.kind === 'missing' ? b.kind === 'missing'
    : b.kind === 'file' && a.identity === b.identity && a.links === b.links && a.content === b.content);
}
async function confirmLocalWrite(b: EdBuffer, name: string, reason: string, write: () => void) {
  const { file, ver, fileFormat, fileCodingVersion, disk, shared } = b, files = host.files;
  const { frame, sel } = E, shown = sel?.buffer, view = shown?.excerptList, viewPt = shown?.pt, viewVer = shown?.ver, readOnly = b.readOnly;
  const validate = () => {
    if (E.frame !== frame || E.sel !== sel || sel?.buffer !== shown || !E.buffers.includes(b) ||
        host.files !== files || host.asyncFiles || b.shared !== shared || b.file !== file || b.ver !== ver ||
        b.fileFormat !== fileFormat || b.fileCodingVersion !== fileCodingVersion || b.disk !== disk || b.readOnly !== readOnly ||
        (view && (shown!.excerptList !== view || shown!.pt !== viewPt || shown!.ver !== viewVer)))
      return signal('user-error', `${fileLabel(name)}: save target changed while awaiting confirmation; save again`);
  };
  if (!await yesOrNo(`${fileLabel(name)} ${reason}; save anyway?`, validate, true))
    return signal('file-error', `${fileLabel(name)} not saved`);
  validate();
  write();
}
function writeTo(b: EdBuffer, given: string, ensureFinalNewline = true, projected?: ProjectedSave, checkpoint?: () => void) {
  if (b.excerptList || b.excerpt || Ed.listLanguageDisplay(b)) return refuseExcerptWrite();
  if (b.fileFormat?.binary) return signal('buffer-read-only', b);
  const remote = Ed.hooks.remoteFiles, ssh = remote?.isPath(given) ? remote : null;
  const name = ssh ? given : fileOf(given);
  const finalNewline = ensureFinalNewline && truthy(L.get('require-final-newline'));
  const prepare = () => {
    const addNewline = finalNewline && b.modified && b.fileCodingVersion !== b.ver && b.rope.length > 0 && b.rope.charCodeAt(b.rope.length - 1) !== 10;
    if (addNewline) {
      Ed.checkRO(b);
      Ed.editText(b, b.rope.length, 0, '\n');
    }
    checkpoint?.();
    return addNewline;
  };
  const write = () => {
    prepare();
    if (ssh) return ssh.save(b, name).then(saved => {
      if (b.file === name) b.disk = undefined;
      return saved;
    });
    if (host.asyncFiles) {
      const path = browserFilePath(given, b);
      if (path !== null) return writeBrowserFile(b, path);
      return writeServerFile(b, given, b.text, true);
    }
    let ok: boolean;
    try { ok = Ed.Store.set(name, b.text, b.fileFormat); }
    catch (e) { return signal('file-error', `Cannot write ${name}: ${fileHostError(e)}`); }
    if (!ok) return signal('file-error', `Cannot write ${name}: storage refused the save`);
    b.file = name; Ed.markSaved(b); noteDisk(b);
    b.fileCodingVersion = undefined;
    localReadCoding.delete(b);
    Ed.hooks.wrote?.(b, name);
    Ed.message(`Wrote ${fileLabel(name)}`);
  };
  if (ssh || host.asyncFiles) return write();
  const files = host.files, visited = b.file === name;
  if (projected?.permit || files?.writeChecked) {
    const permit = projected?.permit ?? { files: files!, revision: checkedDiskState(files!, name) };
    const { revision } = permit, baseline = visited ? b.disk?.revision : undefined;
    if (baseline && !sameDiskLocation(baseline, revision))
      return signal('file-error', `${name}: file identity changed; revisit its source`);
    if (baseline?.kind === 'file' && revision.kind === 'file' && baseline.links !== revision.links)
      return signal('file-error', `${name}: link count changed; revisit its source`);
    const readOnly = revision.kind === 'file' && revision.readOnly === true;
    const commit = () => {
      const previous = E.current;
      E.current = b;
      try {
        projected?.validate();
        const { file, disk, shared } = b;
        const addedNewline = prepare();
        if (E.current !== b || !E.buffers.includes(b) || b.file !== file || b.disk !== disk || b.shared !== shared ||
            host.files !== permit.files || host.asyncFiles || Ed.hooks.remoteFiles?.isPath(name))
          return signal('user-error', `${name}: save target changed before writing; save again`);
        if (addedNewline) projected?.validate();
        writeLocalFile(b, name, permit, readOnly);
        if (!projected?.permit) Ed.message(`Wrote ${fileLabel(name)}`);
      } finally { if (E.current === b) E.current = previous; }
    };
    const conflict = !projected?.permit && !((baseline && sameDiskRevision(baseline, revision)) || (!visited && revision.kind === 'missing'));
    if (!conflict && !readOnly) return commit();
    const reason = conflict ? baseline ? 'changed on disk' : visited ? 'has no verified disk baseline' : 'already exists' : '';
    return confirmLocalWrite(b, name, reason + (readOnly ? (reason ? ' and ' : '') + 'is read-only on disk' : ''), commit);
  }
  if (visited && files?.stamp && b.disk && !b.shared) {
    const stamp = files.stamp(name);
    if (stamp !== null && stamp !== b.disk.stamp) return confirmLocalWrite(b, name, 'changed on disk', () => {
      if (files.stamp!(name) !== stamp) return signal('file-error', `${name}: changed during confirmation; not saved`);
      write();
    });
  }
  return write();
}

/* Install the receipt before notifying observers, which may edit or write the source again. */
function writeLocalFile(b: EdBuffer, file: string, { files, revision: expected }: LocalSavePermit, allowReadOnly: boolean) {
  const notify = Ed.hooks.filesChanged, watch = looksAt(file);
  const { file: original, ver, disk, fileFormat: format, text } = b;
  let revision: EdDiskFileRevision;
  try { revision = files.writeChecked!(file, text, format, expected, allowReadOnly); }
  catch (e) { return checkedWriteError(file, e); }

  if (E.buffers.includes(b) && b.file === original && b.disk === disk && !b.shared) {
    b.file = file;
    if (b.ver === ver && b.fileFormat === format) {
      Ed.markSaved(b);
      b.fileCodingVersion = undefined;
    }
    recordDisk(b, watch ? revision.stamp : undefined, text, format, revision);
    if (watch) armPoll();
    localReadCoding.delete(b);
  }
  try { notify?.([{ path: file, type: expected.kind === 'missing' ? 1 : 2 }]); } catch (e) { Ed.reportError(e); }
  try { Ed.hooks.wrote?.(b, file); } catch (e) { Ed.reportError(e); }
}

type ListSaveTarget = {
  source: EdBuffer; file: string | null; label: string; token: number; disk: EdBuffer['disk'];
  format: EdBuffer['fileFormat']; coding: EdBuffer['fileCodingVersion']; canonical?: string;
};
type ListSaveAuthority = { files: EdHostFiles; file: string; revision: EdWritableDiskRevision };
function listSaveAuthority(target: ListSaveTarget): ListSaveAuthority {
  const { source: b, file, label, disk } = target, files = host.files;
  if (!file) return signal('user-error', `${label} has no visited file; visit its source to choose a save target`);
  if (b.file !== file || !E.buffers.includes(b) || b.disk !== disk)
    return signal('user-error', `${label}: source or accepted disk revision changed; save again`);
  if (!files?.writeChecked || !files.diskState || !files.sameFile || host.asyncFiles || b.shared || b.brainNote || b.brainBody || b.saveLocalBuffer ||
      fileOf(file) !== file || !disk?.revision || !looksAt(file))
    return signal('user-error', `${label}: cannot verify its save authority from a list; visit its source`);
  if (b.readOnly || b.fileFormat?.binary) return signal('user-error', `${label}: source is read-only`);
  const canonical = files.truename(file);
  if (target.canonical !== undefined && target.canonical !== canonical)
    return signal('user-error', `${label}: file identity changed; visit its source`);
  target.canonical = canonical;
  checkListWriter(b, file, files, canonical);
  return { files, file, revision: disk.revision };
}
function checkListWriter(source: EdBuffer, file: string, files: EdHostFiles, canonical?: string) {
  for (const other of E.buffers) {
    if (other === source || !other.file || Ed.hooks.remoteFiles?.isPath(other.file)) continue;
    if (other.shared && (source.shared || !Ed.hooks.localDaemonFiles)) continue;
    if (!other.modified && !(other.shared && (other.inflight || other.queue?.length || other.sync?.guardedPending))) continue;
    if (files.sameFile?.(file, other.file) || files.truename(other.file) === (canonical ??= files.truename(file)))
      return signal('user-error', `Ambiguous writers for the same file: ${file} and ${other.file} (${other.name})`);
  }
}
function checkListDisk(target: ListSaveTarget): LocalSavePermit {
  const { files, file, revision } = listSaveAuthority(target);
  const now = checkedDiskState(files, file);
  if (now.kind === 'missing' && revision.kind === 'file') return signal('file-error', `${file}: deleted on disk; not saved`);
  if (!sameDiskRevision(now, revision)) return signal('file-error',
    now.kind === 'file' && now.stamp === target.disk?.conflict ? `${file}: disk changes conflict with local edits; disk contents kept`
      : `${file}: changed on disk since it was read; disk contents kept`);
  return { files, revision: now };
}
/* Make the written revision an undo boundary even when saving from another
   buffer. The writer can checkpoint before notifying observers. */
function withSaveUndo<T>(b: EdBuffer, action: (checkpoint?: () => void) => T): T {
  if (b.shared || E.suppressUndo) return action();
  Ed.flushPendingUndo(b);
  let base = Ed.snap(b);
  const checkpoint = () => {
    if (b.ver === base.ver || !E.buffers.includes(b)) return;
    Ed.recordUndo(b, base, false);
    base = Ed.snap(b);
  };
  let result: T;
  try { result = action(checkpoint); } finally { checkpoint(); }
  return result instanceof Promise ? result.finally(checkpoint) as T : result;
}
function runAfterSave(b: EdBuffer) {
  if (!E.buffers.includes(b)) return;
  try {
    withSaveUndo(b, () => {
      const previous = E.current; E.current = b;
      try { L.runHook('after-save-hook'); } finally { E.current = previous; }
    });
  } catch (e) { Ed.reportError(e); }
}

function hasUnsavedSourceWork(source: EdBuffer) {
  return source.modified || !!(source.shared &&
    (source.inflight || source.queue?.length || source.saving || source.sync?.opening || source.sync?.guardedPending));
}
function checkSharedWriter(source: EdBuffer) {
  // Only a host attached over its local daemon transport can interpret these paths locally.
  if (Ed.hooks.localDaemonFiles && host.files && !host.asyncFiles && source.file)
    checkListWriter(source, source.file, host.files);
}
async function prepareSharedProjection(source: EdBuffer) {
  checkSharedWriter(source);
  const permit = await Ed.sync.prepareProjectionSave(source);
  checkSharedWriter(source); // A local visitor may have become dirty while the daemon checked the file.
  return permit;
}
async function saveSharedProjection(view: EdBuffer, source: EdBuffer, permit: string, validate: () => void) {
  E.current = source;
  try {
    L.runHook('before-save-hook');
    if (E.current !== source) return signal('user-error', `${source.name}: save hook changed the current buffer`);
  } finally { if (E.current === source) E.current = view; }
  // The approval covered one exact source revision. A hook that changes it
  // must not silently expand that approval (or race its edits against the save).
  validate();
  checkSharedWriter(source);
  await Ed.sync.saveProjection(source, permit);
  runAfterSave(source);
}
async function saveSharedExcerpt(view: EdBuffer, source: EdBuffer) {
  const file = source.file, token = Ed.excerptSourceToken(source), format = source.fileFormat;
  const currentWindow = Ed.captureListWindow(E.sel?.buffer === source ? source : view);
  const validate = () => {
    if (!currentWindow() || E.current !== view || view.excerpt?.source !== source ||
        !Ed.excerptBounds(view) || source.file !== file || Ed.excerptSourceToken(source) !== token || source.fileFormat !== format)
      return signal('user-error', `${source.name}: selected source changed; save again`);
    Ed.checkExcerptSave(view);
  };
  if (!hasUnsavedSourceWork(source)) { Ed.message('(No source changes need to be saved)'); return false; }
  const permit = await prepareSharedProjection(source);
  validate();
  await saveSharedProjection(view, source, permit, validate);
  Ed.message(`Wrote ${file}`);
  return false;
}
async function saveListSource(view: EdBuffer, target: ListSaveTarget, checkOrigin: () => void, atPoint: (() => boolean) | null, permit?: string) {
  const b = target.source;
  const unchanged = () => Ed.excerptSourceToken(b) === target.token && b.fileFormat === target.format &&
    b.fileCodingVersion === target.coding && b.modified;
  const checkSelected = () => {
    checkOrigin();
    if (E.current !== view || !view.excerptList!.sources().includes(b) || (atPoint && !atPoint()) || !unchanged())
      return signal('user-error', `${target.label}: the selected source or its changes are stale; save again`);
  };
  checkSelected();
  if (permit !== undefined) return saveSharedProjection(view, b, permit, checkSelected);
  checkListDisk(target);

  // Format the approved owner, not the view. Formatting may retire raw
  // occurrences, but cannot select a different owner for the save.
  let formatted = false;
  const formatting = Ed.hooks.formatOnSave?.('save-buffer', [], {
    source: b, check: checkSelected, changed: () => {
      formatted = true;
      target.token = Ed.excerptSourceToken(b);
      target.format = b.fileFormat; target.coding = b.fileCodingVersion;
    },
  });
  const reportFormat = formatting ? await formatting : null;
  if (formatting) {
    if (!formatted) checkSelected();
    else {
      checkOrigin();
      if (E.current !== view || !unchanged()) return signal('user-error', `${target.label}: the source changed after formatting; save again`);
    }
  }

  await withSaveUndo(b, checkpoint => {
    E.current = b;
    try {
      L.runHook('before-save-hook');
      checkOrigin();
      if (E.current !== b) return signal('user-error', `${target.label}: save hook changed the current buffer`);
      const validate = () => {
        checkOrigin();
        listSaveAuthority(target);
      };
      return writeTo(b, target.file!, true, { permit: checkListDisk(target), validate }, checkpoint);
    } finally { if (E.sel?.buffer === view) E.current = view; }
  });
  if (E.buffers.includes(b)) runAfterSave(b);
  reportFormat?.();
}

function saveExcerptList(view: EdBuffer, single: boolean) {
  Ed.checkListSave(view); // Also refuse nested saves synchronously inside a pending write plan.
  return saveList(view, single);
}
async function saveList(view: EdBuffer, single: boolean) {
  const list = view.excerptList!, active = single ? Ed.captureListTarget(view) : null, currentWindow = Ed.captureListWindow(view);
  const selected = active && Ed.listOccurrence(view);
  if (single && !selected) return signal('user-error', 'No live source at point to save');
  const sources = (selected ? [selected.source] : list.sources()).filter(hasUnsavedSourceWork);
  if (!sources.length) { Ed.message('(No source changes need to be saved)'); return false; }
  const targets: ListSaveTarget[] = sources.map(source => ({
    source, file: source.file, label: source.file ?? source.name, token: Ed.excerptSourceToken(source),
    disk: source.disk, format: source.fileFormat, coding: source.fileCodingVersion,
  }));
  const checkOrigin = () => {
    if (!currentWindow() || !E.buffers.includes(view))
      return signal('user-error', 'The excerpt list window changed; save again');
    Ed.checkListSave(view);
  };
  const labels = (ts: ListSaveTarget[]) => ts.map(t => t.label).join(', ') || 'none';
  const saved: ListSaveTarget[] = [], skipped: ListSaveTarget[] = [];
  let i = 0, all = single;
  const checkPending = (target: ListSaveTarget, answering = false) => {
    checkOrigin();
    const b = target.source;
    if (E.current !== view) return signal('user-error', 'The excerpt list is no longer current; save again');
    if (!hasUnsavedSourceWork(b) || !list.sources().includes(b) || Ed.excerptSourceToken(b) !== target.token || b.file !== target.file ||
        b.disk !== target.disk || b.fileFormat !== target.format || b.fileCodingVersion !== target.coding)
      return signal('user-error', `${target.label}: changed ${answering ? 'while awaiting confirmation' : 'since the save began'}; save again`);
  };
  const outcome = (reason?: string) =>
    `Saved: ${saved.map(t => t.label + (t.source.modified ? ' (newer changes unsaved)' : '')).join(', ') || 'none'}; ` +
    `Failed: ${reason ? `${targets[i].label} (${reason})` : 'none'}; Skipped: ${labels(skipped)}; ` +
    `Not attempted: ${labels(targets.slice(i + (reason ? 1 : 0)))}`;
  try {
    for (; i < targets.length; i++) {
      const target = targets[i];
      checkPending(target);
      const permit = target.source.shared ? await prepareSharedProjection(target.source) : undefined;
      if (permit !== undefined) checkPending(target);
      if (!all) {
        // An alias with another dirty writer must not get an approval prompt.
        if (permit === undefined) listSaveAuthority(target);
        const point = view.pt, version = view.ver, atPoint = Ed.captureListTarget(view);
        let answer: string | undefined;
        for (;;) {
          const prompt = `Save whole source file ${target.label} (including changes outside the excerpts)? (y, n, ! or q) `;
          answer = L.chr(await Ed.readChar(prompt, undefined, undefined, checkOrigin, true))?.toLowerCase();
          if (answer === 'y' || answer === 'n' || answer === '!' || answer === 'q') break;
          checkPending(target, true);
          Ed.ding();
        }
        if (answer === 'q') { Ed.message(`Save stopped. ${outcome()}`); return false; }
        checkPending(target, true);
        if (view.pt !== point || view.ver !== version || atPoint && !atPoint())
          return signal('user-error', 'The excerpt list or active occurrence changed while awaiting confirmation; save again');
        if (answer === 'n') { skipped.push(target); continue; }
        all = answer === '!';
      }
      await saveListSource(view, target, checkOrigin, active, permit);
      saved.push(target);
    }
  } catch (e) {
    if (L.isQuit(e)) { Ed.message(`Save cancelled. ${outcome()}`); throw e; }
    const reason = e instanceof Error && !(e instanceof L.SchemeError) ? e.message : Ed.errorText(e);
    return signal('user-error', outcome(reason));
  }
  Ed.message(outcome());
  return false;
}
CMD('save-source-at-point', '', '', 'Save only the whole source at point in an excerpt list, including its changes outside the excerpts.', () => {
  Ed.checkSaveContext();
  const view = cur();
  if (Ed.listLanguageDisplay(view)) return refusePrivateListSave();
  if (!view.excerptList) return signal('user-error', 'This command needs an excerpt list');
  return saveExcerptList(view, true);
});

Ed.saveLocalFile = (b, ensureFinalNewline) => {
  Ed.checkSaveContext();
  if (!b.file || b.shared || Ed.hooks.remoteFiles?.isPath(b.file)) return signal('user-error', 'Not a local file buffer');
  return writeTo(b, b.file, ensureFinalNewline);
};
// The save and write-file commands may finish in another buffer after a shared or remote save.
function saveCommand(name: string, spec: PrimsSpec, params: string, doc: string,
    save: (b: EdBuffer, args: SchemeValue[], checkpoint?: () => void, fromExcerpt?: boolean) => SchemeValue | void | Promise<unknown>) {
  CMD(name, spec, params, doc, args => {
    Ed.checkSaveContext();
    const from = cur(), b = from.excerpt?.source ?? from;
    if (Ed.listLanguageDisplay(from)) return refusePrivateListSave();
    if ((from.excerptList || from.excerpt) && (name !== 'save-buffer' || args.length)) return refuseExcerptWrite();
    if (from.excerptList) return saveExcerptList(from, false);
    if (from.excerpt) Ed.checkExcerptSave(from);
    if (from.excerpt && (!E.buffers.includes(b) || !Ed.excerptBounds(from)))
      return signal('user-error', 'This excerpt is unavailable; visit its source to save');
    if (from.excerpt && !b.file && !b.brainBody && !b.brainNote && !b.saveLocalBuffer)
      return signal('user-error', `Visit ${b.name} (M-x excerpt-visit-source) to choose its save target`);
    if (from.excerpt && b.shared) return saveSharedExcerpt(from, b);
    // Both hooks, require-final-newline and the backend see the owner, never the projection.
    // Do not retain a dynamic current-buffer binding while remote/browser I/O is pending.
    const result = withSaveUndo(b, checkpoint => {
      E.current = b;
      const { file, shared } = b;
      try {
        if (name === 'save-buffer') L.runHook('before-save-hook');
        if (E.current !== b || !E.buffers.includes(b) || b.file !== file || b.shared !== shared)
          return signal('user-error', 'Source changed during save hook');
        if (from.excerpt) Ed.checkExcerptSave(from);
        return save(b, args, checkpoint, !!from.excerpt);
      } finally { if (from !== b) E.current = from; }
    });
    if (result instanceof Promise) return result.then(value => { runAfterSave(b); return value; });
    runAfterSave(b); return result;
  });
}
// Only the interactive spec can offer review, and only in the window where the
// conflict was visible when Save began. A script's (save-buffer) is a plain save.
class SharedConflictOrigin {
  readonly current: () => boolean;
  constructor(b: EdBuffer) {
    const window = Ed.captureListWindow(b), file = b.file, incarnation = b.sync?.incarnation;
    this.current = () => window() && b.file === file && b.sync?.incarnation === incarnation;
  }
  __print() { return '#<shared save origin>'; }
}
saveCommand('save-buffer', async () => {
  const b = cur();
  if (Ed.listLanguageDisplay(b)) return refusePrivateListSave();
  if (b.shared && b.file && b.meta?.diskChanged) return [new SharedConflictOrigin(b)];
  if (b.excerptList || b.excerpt || b.file || b.brainNote || b.brainBody || b.saveLocalBuffer) return [];
  return [await (Ed.hooks.readFileName?.('File to save in: ') ||
    Ed.readMini('File to save in: ', b.name.replace(/[*\s]/g, '') || 'untitled', () => Ed.Store.list()))];
},
  '&optional FILENAME', 'Save the current buffer. In an excerpt list, ask for each dirty whole source in display order: y saves it, n skips it, ! saves it and the remaining sources, and q stops. A fileless ordinary buffer asks for a file name.', (b, [n], checkpoint, fromExcerpt) => {
    if (b.saveLocalBuffer && n === undefined) { b.saveLocalBuffer(); return false; }
    if (b.brainBody) {
      if (n !== undefined) signal('user-error', 'A Brain body cannot be saved as a file');
      return b.brainBody.save();
    }
    if (b.brainNote) {
      if (n !== undefined) signal('user-error', 'A brain note cannot be saved as a file');
      return Brain.saveNote(b);
    }
    if (b.shared && Ed.hooks.saveShared) return Ed.hooks.saveShared(b, n instanceof SharedConflictOrigin ? n.current : undefined);
    if (b.file && !b.modified && b.browserRevision !== null && n === undefined) { Ed.message('(No changes need to be saved)'); return false; }
    const file = n === undefined ? b.file! : str(n), files = host.files;
    const projected = fromExcerpt && files?.writeChecked && !host.asyncFiles && !Ed.hooks.remoteFiles?.isPath(file)
      ? { validate: () => checkListWriter(b, file, files) } : undefined;
    projected?.validate();
    return writeTo(b, file, true, projected, checkpoint) ?? false;
  });
saveCommand('write-file', async () => cur().excerptList || cur().excerpt || Ed.listLanguageDisplay(cur())
  ? refuseExcerptWrite() : [await readFileName('Write file: ')], 'FILENAME', 'Save the current buffer to FILENAME and visit that file.', (b, [n], checkpoint) => {
  if (b.brainBody) signal('user-error', 'A Brain body cannot be saved as a file');
  if (b.brainNote) signal('user-error', 'A brain note cannot be saved as a file');
  const name = str(n);
  const destination = Ed.hooks.remoteFiles?.isPath(name) ? name : host.asyncFiles ? browserFilePath(name, b) : fileOf(name);
  const finish = () => {
    const label = host.asyncFiles && b.file ? fileLabel(b.file) : name;
    if (!Ed.getBuffer(label) && !b.name.startsWith('*')) b.name = label;
    const mode = Ed.modeFor(name);
    if (mode !== 'fundamental-mode' && mode !== b.mode) { b.mode = mode; turnOnVisitedMode(b); }
    return false;
  };
  const r = writeTo(b, name, true, undefined, checkpoint);
  return r instanceof Promise ? r.then(() => destination !== null && b.file === destination && E.buffers.includes(b) ? finish() : false) : finish();
});

/* The lines a save would change in the visited file (Rope.changedLines of the file's text and the buffer's),
   which ws-butler trims (scm/prog.scm). Read from the store, so the file as it is now, not as it was visited. */
D('buffer-changed-lines', '', 'The lines of the current buffer that differ from its visited file, as a list of (FIRST . LAST) line numbers, ascending; every line when the file does not exist yet; #f for a buffer with no file, one on another machine, or a file that cannot be read.', () => {
  const b = cur();
  if (!b.file || b.shared || b.fileFormat?.binary || Ed.hooks.remoteFiles?.isPath(b.file)) return false;
  if (host.asyncFiles) return false; // A synchronous hook cannot read the browser's saved bytes.
  let old: string | null;
  try {
    if (host.files?.readDisk) {
      const disk = host.files.readDisk(b.file);
      if (disk?.binary) return false;
      old = disk?.text ?? null;
    } else old = Ed.Store.get(b.file);
  } catch (e) { return false; }
  if (old === null && host.files?.exists(b.file)) return false;
  return listOf(globalThis.Rope.changedLines(old ?? '', b.text).map(([f, e]) => L.cons(f + 1, e)));
});
D('capture-buffer-edit-target', '', 'Capture the current window, buffer, revision and accessible bounds for a later checked edit.', () => Ed.captureBufferEditTarget());
D('buffer-edit-target-live?', 'TARGET', 'Whether the same buffer, accessible revision and window still own TARGET.', ([target]) =>
  Ed.isBufferEditTarget(target) && target.live());
D('replaying-cursors?', '', 'Non-#f while a command is visiting the editing cursors.', () => !!globalThis.EdCursors?.replaying());
D('editing-cursor-id', '', 'Stable ID of the cursor currently executing code, or 0 for the primary cursor.', () =>
  globalThis.EdCursors?.editingCursorId() ?? 0);
D('after-buffer-edit!', 'THUNK', 'Run THUNK synchronously after publication of the current text edit. Does not run for a discarded draft.', ([fn]) => {
  const thunk = L.toFn(fn);
  Ed.afterTextPublication(cur(), () => { L.callProc(thunk, []); });
  return false;
});
const checkedReplay = D('call-with-buffer-edit-plan!', 'THUNK', 'Run THUNK in a private editing draft and publish its text as one checked edit if it succeeds.', () => cannotBlock('call-with-buffer-edit-plan!')) as SchemeProcedure;
checkedReplay.gen = function* ([fn]) {
  if (!L.S.canSuspendHere()) return cannotBlock('call-with-buffer-edit-plan!');
  const thunk = L.toFn(fn), plan = Ed.beginBufferEditPlan();
  try { const result = yield* L.S.applyG(thunk, []); plan.commit(); return result; }
  finally { plan.close(); }
};
defEdit('apply-buffer-edits!', 'EDITS [TARGET [PLACE]]', 'Apply ascending disjoint #(BEG END TEXT) splices as one change. TARGET is a captured edit target or a search iterator. An empty insertion validates its site without editing. Pinned fence edits use the checked mapped writer. PLACE is a synchronous thunk run after staging or splicing, before ordinary change observers.', ([edits, target, place]) => {
  if (!L.absent(target) && !Ed.isBufferEditTarget(target)) requireReplacementSource(cur());
  if (!Array.isArray(edits)) return signal('wrong-type-argument', 'expected a vector of edits', edits);
  const pin = L.absent(target) ? undefined : Ed.isBufferEditTarget(target) ? target : Ed.searchEditPin(target);
  const b = pin?.buffer ?? cur(), patches: EdCursorPatch[] = [];
  let start = -1, end = 0, delta = 0;
  for (const row of edits) {
    if (!Array.isArray(row) || row.length !== 3) return signal('wrong-type-argument', 'expected #(BEG END TEXT)', row);
    const a = pos(b, row[0], positionNumber), z = pos(b, row[1], positionNumber), text = str(row[2]);
    if (z < a || a < end || a <= start) return signal('user-error', 'Edit ranges are reversed, overlapping or unordered');
    start = a; end = z;
    patches.push({ pos: a, del: z - a, ins: text, target: a + delta });
    delta += text.length - (z - a);
  }
  const finish = L.absent(place) ? undefined : L.toFn(place);
  Ed.applyBufferEdits(b, patches, pin, finish && (() => { L.callProc(finish, []); }));
  return false;
});

D('write-region', 'START END FILENAME', 'Write the text from START to END to FILENAME. With both bounds #f, write the whole buffer.', ([s, e, f]) => {
  Ed.checkSaveContext();
  const b = cur();
  if (b.excerptList || b.excerpt || Ed.listLanguageDisplay(b)) return refuseExcerptWrite();
  const name = str(f), remote = Ed.hooks.remoteFiles;
  if (b.fileFormat?.binary) return signal('buffer-read-only', b);
  const from = s === false ? 0 : pos(b, s), to = e === false ? b.rope.length : pos(b, e);
  const whole = from === 0 && to === b.rope.length, file = b.file;
  const write = (visited: boolean) => {
    if (visited) {
      if (!whole) return signal('user-error', 'Cannot write only a region to the visited file');
      const old = E.current; E.current = b;
      try { return L.call('save-buffer', []); } finally { E.current = old; }
    }
    if (remote?.isPath(name)) return remote.writeRegion(name, b, from, to);
    if (host.asyncFiles) {
      const path = browserFilePath(name, b), text = b.rope.slice(from, to);
      if (path === null) return writeServerFile(b, name, text, false);
      return writeBrowserBytes(path, text, whole ? b.fileFormat : undefined).then(() => { Ed.message(`Wrote ${fileLabel(path)}`); return false; });
    }
    const files = host.files, format = whole ? b.fileFormat : undefined;
    if (files?.writeChecked) {
      const path = fileOf(name), revision = checkedDiskState(files, path);
      const readOnly = revision.kind === 'file' && revision.readOnly === true;
      const commit = () => {
        try { files.writeChecked!(path, b.rope.slice(from, to), format, revision, readOnly); }
        catch (e) { return checkedWriteError(path, e); }
        try { Ed.hooks.filesChanged?.([{ path, type: revision.kind === 'missing' ? 1 : 2 }]); }
        catch (e) { Ed.reportError(e); }
        Ed.message(`Wrote ${fileLabel(path)}`);
        return false;
      };
      return readOnly ? confirmLocalWrite(b, path, 'is read-only on disk', commit) : commit();
    }
    try { if (!Ed.Store.set(name, b.rope.slice(from, to), format)) throw new Error('Storage refused the save'); }
    catch (e) { return signal('file-error', `Cannot write ${name}: ${fileHostError(e)}`); }
    Ed.message(`Wrote ${name}`); return false;
  };
  if (!file) return write(false);
  if (host.asyncFiles && !b.shared && !remote?.isPath(name)) return write(browserFilePath(name, b) === file);
  if (file === name || (b.shared && b.id === name)) return write(true);
  if (remote?.isPath(file)) return remote.isPath(name) ? remote.sameFile(file, name).then(write) : write(false);
  if (remote?.isPath(name)) return write(false);
  if (b.shared && Ed.hooks.saveShared) {
    const target = host.files ? fileOf(name) : name;
    if (host.asyncFiles && browserFilePath(name, b) !== null) return write(false);
    if (!host.files || Ed.hooks.servedPath?.(target)) {
      return Ed.sync.call({ cmd: 'visit-id', args: [target, b.id] }).then(reply => {
        if (reply.error && reply.error.condition !== 'no_buffer')
          return signal('file-error', reply.error.report || reply.error.condition);
        return write(reply.value === true);
      });
    }
    return write(false);
  }
  const files = host.files;
  return write(!!files && (files.truename(file) === files.truename(name) || !!files.sameFile?.(file, name)));
});
D('file-exists-p', 'FILENAME', 'Non-nil if FILENAME exists. Browser and SSH paths return an asynchronous result.', ([n]) => {
  const name = str(n), remote = Ed.hooks.remoteFiles;
  const path = browserFilePath(name);
  if (path !== null) return host.asyncFiles!.entry(path).then(bool);
  if (host.asyncFiles) return Ed.sync.call({ cmd: 'fs-stat', args: [{ path: name }] }).then(r => {
    if (r.error) return signal('file-error', r.error.report);
    const value = r.value;
    return !!(value && typeof value === 'object' && 'entry' in value && value.entry);
  });
  return remote?.isPath(name) ? remote.exists(name).then(bool) : bool(host.files ? host.files.exists(name) : Ed.Store.get(name) !== null);
});
D('delete-file', 'FILENAME', 'Remove FILENAME.', ([n]) => {
  const name = str(n), remote = Ed.hooks.remoteFiles;
  if (remote?.isPath(name)) return remote.remove(name, false).then(() => false);
  const path = browserFilePath(name);
  if (path !== null) return host.asyncFiles!.remove(path).then(() => false);
  if (host.asyncFiles) return (async () => {
    const slash = name.lastIndexOf('/'), dir = slash < 0 ? null : name.slice(0, slash) || '/';
    const list = await Ed.sync.call({ cmd: 'fs-list', args: [dir === null ? {} : { dir }] });
    if (list.error) return signal('file-error', list.error.report);
    const listing = list.value;
    if (!listing || typeof listing !== 'object' || !('dir' in listing) || !('identity' in listing))
      return signal('file-error', 'The server did not return a directory identity');
    const result = await Ed.sync.call({ cmd: 'fs-delete', args: [{ dir: listing.dir, identity: listing.identity, name: name.slice(slash + 1), recursive: false }] });
    if (result.error) return signal('file-error', result.error.report);
    const value = result.value;
    if (!value || typeof value !== 'object' || !('deleted' in value) || value.deleted !== true)
      return signal('file-error', `Cannot delete ${name}: directory is not empty`);
    return false;
  })();
  Ed.Store.del(name); return false;
});
D('directory-files', '&rest ARGS', 'Names in an SSH directory, or all local saved files.', ([dir]) => {
  const remote = Ed.hooks.remoteFiles;
  if (typeof dir === 'string' && remote?.isPath(dir)) return remote.list(dir).then(r => listOf(r.entries.map(e => e.name).sort()));
  const path = browserFilePath(typeof dir === 'string' ? dir : '.');
  if (path !== null) return host.asyncFiles!.list(path).then(r => listOf(r.entries.map(e => e.name).sort()));
  if (host.asyncFiles) return Ed.sync.call({ cmd: 'fs-list', args: [typeof dir === 'string' ? { dir } : {}] }).then(r => {
    if (r.error) return signal('file-error', r.error.report);
    const value = r.value;
    if (!value || typeof value !== 'object' || !('entries' in value) || !Array.isArray(value.entries))
      return signal('file-error', 'The server did not return a directory listing');
    return listOf(value.entries.map(e => String(e.name)).sort());
  });
  return listOf(Ed.Store.list());
});
D('%after-file-save', 'RESULT THEN', 'Call THEN after RESULT completes (internal).', ([r, then]) =>
  r instanceof Promise ? r.then(() => L.apply(then, [])) : L.apply(then, []));

/* ---------- leaving Edwin (DT1) ----------
   A host that runs Edwin as a program sets hooks.killEmacs(code), which ends it with exit status CODE, and
   hooks.suspendFrame(), which stops it until the shell resumes it (the terminal frame: C-z, then fg). A page
   sets neither: there the commands below say how to leave instead. */
const LEAVE_PAGE = 'Edwin runs inside this page; close the tab to quit.';
const exitCode = (a: SchemeValue) => (a === undefined || a === false || a === NIL ? 0 : a === true ? 1 : num(a) & 255);
const modifiedFiles = () => E.buffers.filter(b => b.file && b.modified);
const modifiedBuffers = () => E.buffers.filter(b => !b.excerpt && !b.excerptList && b.modified);
function saveFrom(b: EdBuffer) {
  const was = E.current; E.current = b;
  try { return L.call('save-buffer', []); } finally { E.current = was; }
}
function guardBrainDraftsOnExit() {
  const b = E.buffers.find(b => (b.brainBody || b.brainNote) && (b.saving || b.modified));
  if (b) signal('user-error', `${b.name}: ${b.saving ? 'Brain save in progress' : 'unsaved Brain draft'}; not exiting`);
}
D('can-kill-emacs?', '', 'True when this host runs Edwin as a program that kill-emacs can end (the desktop shell); #f in a page.', () => bool(Ed.hooks.killEmacs));
D('display-graphic-p', '&optional FRAME', 'True unless the selected frame is drawn on a character terminal.', () => bool(!(E.frame && E.frame.backend && E.frame.backend.tty)));
D('modified-file-buffers', '', 'The buffers that visit a file and have unsaved changes.', () => listOf(modifiedFiles()));
D('modified-buffers', '', 'All live buffers with unsaved changes, including fileless buffers.', () => listOf(modifiedBuffers()));
CMD('kill-emacs', '', '&optional ARG', 'End the program with exit status ARG (0 when absent, 1 for #t), dropping unsaved changes.', ([a]) => {
  if (!Ed.hooks.killEmacs) { Ed.message(LEAVE_PAGE); return false; }
  guardBrainDraftsOnExit();
  Ed.hooks.killEmacs(exitCode(a)); return false;
});
CMD('suspend-frame', '', '', 'Stop the program until the shell resumes it (C-z in a terminal, then fg).', () => {
  if (!Ed.hooks.suspendFrame) { Ed.message('Nothing to suspend: Edwin runs inside this page'); return false; }
  Ed.hooks.suspendFrame(); return false;
});
/* C-x C-c: offer to save each changed file, then confirm leaving with changes still unsaved (Emacs's order).
   With a prefix argument every changed file is saved without asking. */
CMD('save-buffers-kill-terminal', async () => {
  if (!Ed.hooks.killEmacs) return [false];
  guardBrainDraftsOnExit();
  const all = E.prefixArg !== null && E.prefixArg !== undefined;
  for (const b of modifiedFiles()) {
    let save = all;
    while (!all) {
      const ch = L.chr(await Ed.readChar(`Save file ${b.file}? (y, n, ! or q) `));
      if (ch === 'y' || ch === 'Y' || ch === ' ') { save = true; break; }
      if (ch === 'n' || ch === 'N') break;
      if (ch === '!') { for (const x of modifiedFiles()) await saveFrom(x); break; }
      if (ch === 'q' || ch === 'Q') return [false];
      Ed.ding();
    }
    if (save) await saveFrom(b);
  }
  if (modifiedBuffers().length) {
    const v = (await Ed.readMini('Modified buffers exist; exit anyway? (yes or no) ', '')).trim();
    if (v !== 'yes') return [false];
  }
  return [true];
}, '&optional GO', 'Offer to save each changed file, then end the program (C-x C-c). In a page it says how to leave.', ([go]) => {
  if (!Ed.hooks.killEmacs) { Ed.message(LEAVE_PAGE); return false; }
  if (truthy(go)) { guardBrainDraftsOnExit(); Ed.hooks.killEmacs(0); }
  return false;
});
/* Positional facts for whole-buffer listings, including the final empty line, if any. */
D('%buffer-lines', '', 'Vector of the full buffer lines, without their newlines, in order.', () => cur().text.split('\n'));
D('%absolute-line-position', 'LINE [INDENTED [BUFFER]]', 'Position at the start of absolute LINE, or at its first non-blank character when INDENTED is non-#f.', ([n, indented, b]) => {
  const rope = Ed.toBuffer(b ?? false).rope, start = Ed.lineStartOf(rope, num(n));
  return (truthy(indented) ? EvilCore.firstNonBlank(rope, start) : start) + 1;
});

/* A preview moves the original buffer during recursive edit, not the minibuffer.
   The owning Scheme caller decides when to restore the saved point and scroll. */
D('%point-preview', '', 'Capture point and window start. Return a procedure that previews a one-based position, or restores point and scroll when called with #f.', () => {
  const b = cur(), w = E.sel, pt = b.pt, start = w?.start ?? 0, recenter = E.recenter;
  return ([p]: SchemeValue[]) => {
    if (p === false) {
      b.pt = clampPos(b, pt);
      if (w) w.start = start;
      if (E.sel === w) E.recenter = recenter;
    } else {
      b.pt = clampPos(b, num(p) - 1);
      if (E.sel === w) E.recenter = 'center';
    }
    return false;
  };
});

/* The buffer's definitions from its grammar's tags query, else its dialect's defining forms
   (past quote, Clojure metadata and an opening parenthesis before the name), or paragraph headings. */
D('%buffer-definitions', '', 'Vector of #(NAME KIND POSITION) definitions in the full buffer, in source order. Positions are one-based.', () => {
  const b = cur();
  const tagged = Ed.syntax ? Ed.syntax.imenu(b) : null;
  if (tagged) return tagged.map(({ name, kind, pos }) => [name, kind, pos + 1]);
  const t = b.text, out: SchemeValue[][] = [], dialect = Ed.lispDialect(b);
  if (dialect) {
    const heads = Ed.lispDefiners[dialect].map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const re = new RegExp(`^\\((${heads})\\s+(?:'|\\^[^\\s()[\\]{}"]+\\s+)*\\(?([^\\s()[\\]{}"']+)`, 'gm'); let m: RegExpExecArray | null;
    while ((m = re.exec(t))) out.push([m[2], m[1], m.index + 1]);
  } else {
    const re = /^(\S.{0,60})$/gm; let m: RegExpExecArray | null;
    while ((m = re.exec(t))) if (/^[A-Z#*]/.test(m[1]) && m.index > 0 && t[m.index - 1] === '\n' && (m.index < 2 || t[m.index - 2] === '\n')) out.push([m[1], 'paragraph', m.index + 1]);
  }
  return out;
});
CMD('kill-current-buffer', '', '', 'Kill the current buffer without asking (SPC b k).', () => L.call('kill-buffer', [cur()]));

/* ---------- Scheme-style names for the Emacs predicates ---------- */
for (const [a, b] of [['bob?', 'bobp'], ['eob?', 'eobp'], ['bol?', 'bolp'], ['eol?', 'eolp'], ['region-active?', 'region-active-p'], ['use-region?', 'use-region-p'],
  ['buffer-modified?', 'buffer-modified-p'], ['buffer?', 'bufferp'], ['keymap?', 'keymapp'], ['file-exists?', 'file-exists-p'], ['looking-at?', 'looking-at'],
  ['looking-back?', 'looking-back'], ['string-match?', 'string-match-p'], ['buffer-file-name', 'buffer-file-name']]) if (a !== b && L.fnOrNull(intern(b))) alias(a, b);
D('buffer-file-name', '[buffer]', 'Name of the file BUFFER visits, or #f.', ([b]) => Ed.toBuffer(b === undefined ? false : b).file ?? false);
D('brain-note-buffer?', '', 'Non-nil if the current buffer saves to brain rather than to a file.', () => !!cur().brainNote);
D('buffer-read-only?', '[buffer]', '#t if BUFFER is read-only.', ([b]) => Ed.toBuffer(b === undefined ? false : b).readOnly);
D('buffer-narrowed?', '', 'Is the current buffer restricted, even if the restriction spans its entire text?', () => !!cur().restriction);
D('set-buffer-read-only!', 'flag [buffer]', 'Make the buffer read-only or not.', ([f, b]) => { Ed.toBuffer(b === undefined ? false : b).readOnly = truthy(f); return false; });
D('major-mode', '[buffer]', 'The major mode of BUFFER as a symbol.', ([b]) => intern(Ed.toBuffer(b === undefined ? false : b).mode));
D('buffer-mode-name', '[BUFFER]', 'Human-readable name of BUFFER’s major mode.', ([b]) => { const mode = Ed.toBuffer(b).mode; return Ed.MODE_NAMES[mode] || mode; });
D('set-major-mode!', 'mode [buffer]', 'Set the major mode of BUFFER.', ([m, b]) => { Ed.toBuffer(b === undefined ? false : b).mode = (m as SchemeSym).name; return m; });
D('mark-active?', '', '#t if the mark is active.', () => cur().markActive);

/* ---------- markers (R6.11, R6.14): positions that follow edits ---------- */
const toMarker = (m: SchemeValue, who: string) => (m instanceof Ed.Marker ? m : signal('wrong-type-argument', `${who}: expected a marker, got`, m));
const markerType = (t: SchemeValue) => (t === false || t === undefined || t === NIL ? 'before' : 'after');
D('markerp', 'object', '#t if OBJECT is a marker.', ([x]) => x instanceof Ed.Marker);
alias('marker?', 'markerp');
D('make-marker', '', 'A new marker that points nowhere.', () => new Ed.Marker(null, null));
D('point-marker', '', 'A new marker at point in the current buffer.', () => cur().marker(cur().pt));
D('mark-marker', '', 'The marker of the mark in the current buffer (it moves with the mark).', () => cur()._mark);
D('copy-marker', 'position [type]', 'A new marker at POSITION (a number or marker); TYPE non-#f makes it advance past text inserted at it.', ([p, t]) => {
  const b = p instanceof Ed.Marker ? p.buffer || cur() : cur();
  return b.marker(p instanceof Ed.Marker && p.buffer ? integer(p.pos) : clampPos(b, integer(p) - 1), markerType(t));
});
D('set-marker', 'marker position [buffer]', 'Point MARKER at POSITION in BUFFER (default current); POSITION #f makes it point nowhere.', ([m, p, buf]) => {
  m = toMarker(m, 'set-marker');
  if (p === false || p === NIL) { (m as EdMarker).release(); return m; }
  const b = L.absent(buf) ? (p instanceof Ed.Marker && p.buffer ? p.buffer : cur()) : Ed.toBuffer(buf);
  // Copying a marker in its own buffer preserves its binding even outside narrowing.
  return (m as EdMarker).set(b, p instanceof Ed.Marker && p.buffer === b ? integer(p.pos) :
    clampPos(b, (p instanceof Ed.Marker ? integer(num(p)) : integer(p)) - 1));
});
alias('move-marker', 'set-marker');
D('marker-position', 'marker', 'The position MARKER points at, or #f.', ([m]) => { m = toMarker(m, 'marker-position'); return (m as EdMarker).pos === null || !(m as EdMarker).buffer ? false : (m as EdMarker).pos! + 1; });
D('marker-buffer', 'marker', 'The buffer MARKER points into, or #f.', ([m]) => toMarker(m, 'marker-buffer').buffer || false);
D('marker-deleted?', 'MARKER', 'Whether an edit deleted the position tracked by MARKER.', ([m]) => !!toMarker(m, 'marker-deleted?').dead);
D('marker-insertion-type', 'marker', '#t if MARKER advances past text inserted at it.', ([m]) => toMarker(m, 'marker-insertion-type').type === 'after');
D('set-marker-insertion-type', 'marker type', 'TYPE non-#f makes MARKER advance past text inserted at it; #f keeps it before.', ([m, t]) => { toMarker(m, 'set-marker-insertion-type').type = markerType(t); return t; });

/* ---------- hooks (R4.22): every JS hook user code may want has a Scheme hook variable ---------- */
for (const [name, doc] of [
  ['pre-command-hook', 'Procedures called before each command.'],
  ['before-change-functions', 'Procedures called with (beg end) before a change to the text of the current buffer.'],
  ['after-change-functions', 'Procedures called with (beg end old-len) after a change to the text of the current buffer.'],
  ['find-file-hook', 'Procedures called after a file is visited, with its buffer current.'],
  ['before-save-hook', 'Procedures called before a buffer is saved.'],
  ['after-save-hook', 'Procedures called after a buffer is saved. Edits by the hook are unsaved and undo separately from the written state.'],
  ['kill-buffer-hook', 'Procedures called with the buffer current before it is killed.'],
  ['buffer-list-update-hook', 'Procedures called when a buffer is made or killed.'],
  ['window-configuration-change-hook', 'Procedures called after a command changes the windows or what they show.'],
  ['focus-in-hook', 'Procedures called when a frame gets the keyboard.'],
  ['focus-out-hook', 'Procedures called when a frame loses the keyboard.'],
]) L.defvar(name, NIL, doc);
L.magic('inhibit-modification-hooks', () => !!E.inhibitModHooks, v => { E.inhibitModHooks = truthy(v); }, 'Non-#f stops before- and after-change-functions from running.');
D('edit-origin', '', 'Who made the change a change hook is running for: local, remote, server, disk or agent (R4.23).', () => intern(E.editOrigin));

/* ---------- buffer-local variables (R4.26) ---------- */
const symName = (x: SchemeValue, who: string) => (x instanceof Sym ? x.name : signal('wrong-type-argument', `${who}: expected a symbol, got`, x));
const bufArg = (b: SchemeValue) => (L.absent(b) ? cur() : Ed.toBuffer(b));
D('make-local-variable', 'variable', 'Give VARIABLE a value of its own in the current buffer, starting from the default value.', ([v]) => { Ed.makeLocal(cur(), symName(v, 'make-local-variable')); return v; });
D('make-variable-buffer-local', 'variable', 'Make VARIABLE get a buffer-local value whenever it is set.', ([v]) => { Ed.localize(symName(v, 'make-variable-buffer-local')).auto = true; return v; });
D('kill-local-variable', 'variable', 'Drop the current buffer’s own value of VARIABLE.', ([v]) => { const b = cur(); if (b.locals) Ed.killLocal(b, symName(v, 'kill-local-variable')); return v; });
D('local-variable-p', 'variable [buffer]', '#t if VARIABLE has a value of its own in BUFFER.', ([v, b]) => { b = bufArg(b); return !!((b as EdBuffer).locals && (b as EdBuffer).locals!.has(symName(v, 'local-variable-p'))); });
D('buffer-local-value', 'variable buffer', 'The value of VARIABLE in BUFFER.', ([v, b]) => {
  const n = symName(v, 'buffer-local-value'), x = Ed.localValue(Ed.toBuffer(b), n);
  if (x === undefined) signal('void-variable', v); return x;
});
D('buffer-local-variables', '[buffer]', 'An alist of the buffer-local variables of BUFFER and their values.', ([b]) => { b = bufArg(b); return listOf((b as EdBuffer).locals ? [...(b as EdBuffer).locals!].map(([k, x]) => L.cons(intern(k), x)) : []); });
D('kill-all-local-variables', '', 'Drop every buffer-local value of the current buffer except those whose permanent-local property is set.', () => {
  const b = cur(); if (b.locals) for (const k of [...b.locals.keys()]) if (!truthy(symProp(k, 'permanent-local'))) Ed.killLocal(b, k); return false;
});
D('default-value', 'variable', 'The default value of VARIABLE, the one buffers without their own see.', ([v]) => { const x = Ed.defaultValue(symName(v, 'default-value')); if (x === undefined) signal('void-variable', v); return x; });
D('set-default', 'variable value', 'Set the default value of VARIABLE.', ([v, x]) => Ed.setDefault(symName(v, 'set-default'), x));
D('%set-local!', 'variable value', 'Give VARIABLE the value VALUE in the current buffer only (setq-local).', ([v, x]) => Ed.setLocal(cur(), symName(v, 'setq-local'), x));
D('%defvar', 'variable value-thunk doc local', 'defvar: give VARIABLE the value of VALUE-THUNK unless it is bound; LOCAL makes it buffer-local when set.', ([v, th, doc, local]) => {
  const n = symName(v, 'defvar');
  if (Ed.defaultValue(n) === undefined && L.get(n) === undefined) { const x = typeof th === 'function' ? L.apply(th, []) : false; if (Ed.localized.has(n)) Ed.setDefault(n, x); else L.set(n, x); }
  if (typeof doc === 'string') L.S.gdoc.set(n, doc);
  if (truthy(local)) Ed.localize(n).auto = true;
  return v;
});

/* ---------- symbol properties: (put 'sym 'prop value), (get 'sym 'prop) ---------- */
const plists = new Map<string, Map<string, SchemeValue>>();
function symProp(name: string, prop: string) { const p = plists.get(name); const v = p ? p.get(prop) : undefined; return v === undefined ? false : v; }
D('put', 'symbol property value', 'Set PROPERTY of SYMBOL to VALUE. (put \'var \'shared-local #t) makes a buffer-local travel with the buffer (E3).', ([s, p, v]) => {
  const n = symName(s, 'put'), k = symName(p, 'put');
  let pl = plists.get(n); if (!pl) plists.set(n, pl = new Map()); pl.set(k, v);
  const f = L.fnOrNull(s); if (f) L.put(s, k, v);
  return v;
});
D('get', 'symbol property', 'The value of PROPERTY of SYMBOL, or #f.', ([s, p]) => {
  const n = symName(s, 'get'), k = symName(p, 'get'), v = symProp(n, k);
  return v !== false ? v : L.prop(s, k);
});
D('symbol-plist', 'symbol', 'The property list of SYMBOL.', ([s]) => { const pl = plists.get(symName(s, 'symbol-plist')); return listOf(pl ? [...pl].flatMap(([k, v]) => [intern(k), v]) : []); });
Ed.symProp = symProp;

/* ---------- advice (R4.24): advice-add and advice-remove on any global procedure or command ----------
   The global's box gets an accessor: reading it gives a wrapper that runs the advice around the
   original, and defining the name again replaces the original underneath the advice. */
const HOWS = new Set([':around', ':before', ':after', ':override', ':filter-args', ':filter-return']);
/* One piece of advice; a global's advice: the original under it, and the wrapper its box gives. */
interface PrimsAdvice { how: string; fn: SchemeValue; name: string | null | undefined }
interface PrimsAdvised { name: string; orig: SchemeProcedure; list: PrimsAdvice[]; wrapper: SchemeProcedure | null; box: SchemeBox }
/* A procedure's value, or the promise an async command gives. */
type PrimsResult = SchemeValue | Promise<SchemeValue>;
const advised = new Map<string, PrimsAdvised>();
const then = (r: PrimsResult, f: (r: SchemeValue) => SchemeValue) => (r && typeof (r as Promise<SchemeValue>).then === 'function' ? (r as Promise<SchemeValue>).then(f) : f(r as SchemeValue));
function adviceCall(ent: PrimsAdvised, args: SchemeValue[]) {
  let run = (a: SchemeValue[]): PrimsResult => L.callProc(ent.orig, a);
  for (const ad of ent.list.slice().reverse()) {
    const inner = run, f = ad.fn;
    switch (ad.how) {
      case ':around': { const orig = Object.assign((a: SchemeValue[]) => inner(a), { procName: ent.name }); run = a => L.callProc(f, [orig, ...a]); break; }
      case ':before': run = a => { L.callProc(f, a); return inner(a); }; break;
      case ':after': run = a => then(inner(a), r => { L.callProc(f, a); return r; }); break;
      case ':override': run = a => L.callProc(f, a); break;
      case ':filter-args': run = a => inner(arr(L.callProc(f, [listOf(a)]))); break;
      case ':filter-return': run = a => then(inner(a), r => L.callProc(f, [r])); break;
    }
  }
  return run(args);
}
function rewrap(ent: PrimsAdvised) {
  const o = ent.orig, w: SchemeProcedure = args => adviceCall(ent, args);
  for (const k of ['procName', 'doc', 'params', 'interactive', 'arity', 'rest', 'props']) if ((o as PrimsProps)[k] !== undefined) (w as PrimsProps)[k] = (o as PrimsProps)[k];
  w.advised = ent;
  ent.wrapper = w;
}
/* A procedure's properties by name. */
type PrimsProps = SchemeProcedure & Record<string, unknown>;
function adviceAdd(name: string, how: string, fn: SchemeValue, props: { name: string | null }) {
  if (!HOWS.has(how)) signal('error', `Unknown advice type ${how}; use one of ${[...HOWS].join(' ')}`);
  let ent = advised.get(name);
  if (!ent) {
    const box = L.S.gbox(name), d = Object.getOwnPropertyDescriptor(box, 'value');
    if (d && d.get) signal('error', `${name} cannot be advised`);
    if (typeof box.value !== 'function') signal('void-function', intern(name));
    ent = { name, orig: box.value as SchemeProcedure, list: [], wrapper: null, box };
    Object.defineProperty(box, 'value', {
      get: () => ent!.wrapper,
      set: v => { if (typeof v === 'function' && !v.advised) { ent!.orig = v; rewrap(ent!); } else if (v === undefined) unadvise(ent!, v); else if (typeof v !== 'function') unadvise(ent!, v); },
      configurable: true, enumerable: true,
    });
    advised.set(name, ent);
  }
  const pname = props && props.name;
  ent.list = ent.list.filter(a => a.fn !== fn && !(pname && a.name === pname));
  ent.list.unshift({ how, fn, name: pname });
  rewrap(ent);
}
function unadvise(ent: PrimsAdvised, value: SchemeValue) {
  advised.delete(ent.name);
  Object.defineProperty(ent.box, 'value', { value: value === undefined ? undefined : value, writable: true, configurable: true, enumerable: true });
}
function adviceRemove(name: string, fn: SchemeValue) {
  const ent = advised.get(name); if (!ent) return;
  ent.list = ent.list.filter(a => a.fn !== fn && !(typeof fn === 'string' && a.name === fn) && !(fn instanceof Sym && (a.fn === fn || a.name === fn.name)));
  if (ent.list.length) rewrap(ent); else unadvise(ent, ent.orig);
}
D('advice-add', 'symbol how function [props]', 'Run FUNCTION as HOW advice of the global procedure SYMBOL: :around (FUNCTION gets the original first), :before, :after, :override, :filter-args (FUNCTION maps the argument list), :filter-return (FUNCTION maps the value). PROPS may name it: \'((name . my-advice)).', ([s, how, f, props]) => {
  let pname: string | null = null;
  if (!L.absent(props) && props !== NIL) for (const p of arr(props)) if (p instanceof L.Pair && p.car === intern('name')) pname = p.cdr instanceof Sym ? p.cdr.name : String(p.cdr);
  adviceAdd(symName(s, 'advice-add'), symName(how, 'advice-add'), f, { name: pname });
  return false;
});
D('advice-remove', 'symbol function', 'Remove FUNCTION (or the advice of that name) from the advice of SYMBOL.', ([s, f]) => { adviceRemove(symName(s, 'advice-remove'), f); return false; });
D('advice-member-p', 'function symbol', '#t if FUNCTION advises SYMBOL.', ([f, s]) => { const ent = advised.get(symName(s, 'advice-member-p')); return !!ent && ent.list.some(a => a.fn === f || (f instanceof Sym && a.name === f.name)); });
D('advice-original', 'symbol', 'The unadvised procedure of SYMBOL.', ([s]) => { const ent = advised.get(symName(s, 'advice-original')); return ent ? ent.orig : L.toFn(s); });
Ed.adviceOf = name => { const ent = advised.get(name); return ent ? ent.list.map(a => ({ how: a.how, fn: a.fn, name: a.name })) : []; };

/* ---------- minor and derived modes (R4.25) ---------- */
/* As a mode command: called with no argument it toggles when run as a command and turns the mode on
   from Lisp, as in Emacs; a positive prefix turns it on, zero or less off, 'toggle toggles. */
function modeArgOn(arg: SchemeValue, was: boolean) {
  if (arg === intern('toggle')) return !was;
  if (L.absent(arg) || arg === NIL) return true;
  return Ed.prefixNumeric(arg) > 0;
}
const modeVariable = (name: string) => name.replace(/-mode$/, '') + '-enabled';
/* What a minor mode is made from (Ed.defineMinorMode, define-minor-mode). */
interface PrimsMinorMode {
  name: string; variable?: string | null; doc?: string; pretty?: string; global?: boolean; init?: boolean; lighter?: string;
  keymap?: SchemeValue; body?: ((on: boolean, b: EdBuffer) => unknown) | null;
  /* When the command acts on a different target, resolve the argument against its state and return the new state. */
  redirect?: (b: EdBuffer, decide: (was: boolean) => boolean) => boolean | undefined;
}
function defineMinorMode(o: PrimsMinorMode) {
  const name = o.name, v = o.variable || modeVariable(name);
  if (v === name) signal('error', `${name}: the mode variable needs a name of its own`);
  if (o.global) L.defvar(v, !!o.init, o.doc); else { const ent = Ed.localize(v); ent.auto = true; if (ent.def === undefined) ent.def = !!o.init; if (o.doc) L.S.gdoc.set(v, o.doc); }
  L.defvar(name + '-hook', NIL, `Procedures called after ${name} is turned on or off.`);
  if (o.keymap) L.set(name + '-map', o.keymap);
  Ed.minorModes.delete(name);
  Ed.minorModes.set(name, { name, variable: v, global: !!o.global, lighter: o.lighter || '' });
  const spec = async () => [E.prefixArg === null || E.prefixArg === undefined ? intern('toggle') : E.prefixArg];
  CMD(name, spec, '&optional ARG', o.doc || `Toggle ${name}.`, ([arg]) => {
    const b = cur();
    let on = o.redirect?.(b, was => modeArgOn(arg, was));
    if (on === undefined) {
      const was = o.global ? truthy(L.get(v)) : truthy(Ed.localValue(b, v));
      on = modeArgOn(arg, was);
      if (o.global) Ed.setDefault(v, on); else { Ed.makeLocal(b, v); b.locals!.set(v, on); }
      if (o.body) o.body(on, b);
    }
    L.runHook(name + '-hook');
    L.runHook(name + (on ? '-on-hook' : '-off-hook'));
    if (arg === intern('toggle')) Ed.message(`${o.pretty || name} ${on ? 'enabled' : 'disabled'}${o.global ? '' : ' in current buffer'}`);
    return on;
  });
  return intern(name);
}
Ed.defineMinorMode = defineMinorMode;
D('%define-minor-mode', 'name doc plist body', 'define-minor-mode: NAME is the mode, PLIST holds :global :lighter :keymap :init-value :variable :pretty, BODY is a thunk run after each change. The state is in NAME-without-mode-enabled unless :variable names another.', ([s, doc, plist, body]) => {
  const kw = new Map(); const a = arr(plist); for (let i = 0; i + 1 < a.length; i += 2) kw.set(symName(a[i], 'define-minor-mode'), a[i + 1]);
  let km = kw.get(':keymap');
  if (km !== undefined && !(km instanceof Ed.Keymap)) {
    const m = new Ed.Keymap((s as SchemeSym).name + '-map');
    if (km !== false && km !== NIL) for (const p of arr(km)) Ed.defineKey(m, (p as SchemePair).car as string, (p as SchemePair).cdr);
    km = m;
  }
  if (km === undefined && !(L.get((s as SchemeSym).name + '-map') instanceof Ed.Keymap)) km = new Ed.Keymap((s as SchemeSym).name + '-map');
  const lighter = kw.get(':lighter'), pretty = kw.get(':pretty');
  const vr = kw.get(':variable');
  return defineMinorMode({ name: symName(s, 'define-minor-mode'), variable: vr instanceof Sym ? vr.name : null, doc: typeof doc === 'string' ? doc : '', global: truthy(kw.get(':global')), init: truthy(kw.get(':init-value')),
    pretty: typeof pretty === 'string' ? pretty : undefined,
    lighter: typeof lighter === 'string' ? lighter : '', keymap: km, body: typeof body === 'function' ? () => L.apply(body, []) : null });
});
D('minor-mode-list', '', 'Names of the defined minor modes.', () => listOf([...Ed.minorModes.keys()].map(intern)));
D('minor-mode-active-p', 'mode [buffer]', '#t if minor MODE is on in BUFFER.', ([m, b]) => { const mm = Ed.minorModes.get(symName(m, 'minor-mode-active-p')); return !!mm && Ed.minorOn(bufArg(b), mm); });

/* ---------- the visited file on disk: auto-revert and save supersession ----------
   A buffer visiting a file keeps the file's stamp (host.files.stamp: inode, modification time to the nanosecond,
   size) as it last read or wrote it, in b.disk. global-auto-revert-mode looks every auto-revert-interval seconds:
   an unmodified buffer follows disk, and standalone tries a three-way merge into a modified buffer against
   the last accepted disk text. A conflict leaves the accepted stamp and buffer alone; a projected save refuses it.
   Text changes use Ed.applyLineDiff with origin disk, preserving point and marks in one undo step. Binary
   changes cannot merge; on an unmodified buffer they install a fresh byte view or text, without undo.
   Never looked at:
   SSH files, edwind's buffers (b.shared: edwind follows their files itself, server/watch.mts), any buffer of a
   --private session (host.private), and files under the system's temporary directory (host.files.temp: sops's
   decrypted copies). The first buffer to follow arms the poll, not boot: the startup snapshot holds the boot. */
async function yesOrNo(prompt: string, validate?: () => void, freshInputOnly = false) {
  for (;;) {
    const choices = host.asyncFiles ? [['y', 'Yes'], ['n', 'No'], ['C-g', 'Cancel']] as const : undefined;
    const ch = L.chr(await Ed.readChar(prompt + ' (y or n) ', undefined, choices, validate, freshInputOnly));
    if (ch === 'y' || ch === 'Y') return true;
    if (ch === 'n' || ch === 'N') return false;
    Ed.ding();
  }
}
Ed.yesOrNo = yesOrNo;
function underTemp(file: string, checkedReal?: string) {
  const dirs = host.files!.temp;
  if (!dirs?.length) return false;
  const t = checkedReal ?? host.files!.truename(file);
  return dirs.some(d => t === d || t.startsWith(d.replace(/\/$/, '') + '/'));
}
/* Auto-revert looks at PATH, a file or a directory: the desktop program's, outside a --private session and the
   temporary directory. */
function looksAt(path: string, checkedReal?: string) {
  return !!host.files?.stamp && !host.private && !Ed.hooks.remoteFiles?.isPath(path) && !underTemp(path, checkedReal);
}
Ed.looksAt = looksAt;
function diskStamp(file: string) { return looksAt(file) ? host.files!.stamp!(file) : undefined; }
Ed.diskStamp = diskStamp;
/* Keep the saved snapshot with its stamp. A rope fork shares immutable chunks without flattening a visit. */
const diskBases = new WeakMap<NonNullable<EdBuffer['disk']>, { text: Rope | string; format?: EdFileFormat }>();
function recordDisk(b: EdBuffer, stamp: string | null | undefined, text?: string, format = b.fileFormat, revision?: EdWritableDiskRevision) {
  if (stamp === undefined && !revision) { b.disk = undefined; return; }
  const state: NonNullable<EdBuffer['disk']> = { stamp: revision?.kind === 'file' ? revision.stamp : stamp ?? null, revision };
  if (stamp === undefined) state.watch = false;
  else if (Ed.hooks.mergeDisk && !format?.binary)
    diskBases.set(state, { text: text ?? b.rope.flat ?? b.rope.fork(), format });
  b.disk = state;
  Ed.hooks.documentBaselineChanged?.(b);
}
/* Legacy readers take a polling stamp before the read. Checked readers carry their descriptor's receipt. */
function noteDisk(b: EdBuffer, stamp?: string | null, revision?: EdWritableDiskRevision, checkedReal?: string) {
  if (!b.file || b.shared || Ed.hooks.remoteFiles?.isPath(b.file)) { b.disk = undefined; return; }
  const watchStamp = revision ? (looksAt(b.file, checkedReal) ? revision.kind === 'file' ? revision.stamp : null : undefined)
    : stamp !== undefined ? stamp : diskStamp(b.file);
  recordDisk(b, watchStamp, undefined, b.fileFormat, revision);
  if (watchStamp !== undefined) armPoll();
}
Ed.noteDisk = noteDisk;
Ed.retargetLocalFile = (b, file) => {
  const state = b.disk, files = host.files;
  b.file = file;
  if (!state) return;
  const watch = looksAt(file);
  let revision = state.revision;
  if (revision?.kind === 'file' && files?.diskState) {
    try {
      const now = files.diskState(file);
      // Rebind only the name and parent. Keep the last accepted bytes and polling stamp, even if an
      // external writer edited the inode while Dired was moving it.
      if (now.kind === 'file' && now.identity === revision.identity &&
          (now.parent !== revision.parent || now.location !== revision.location))
        revision = { ...revision, parent: now.parent, location: now.location };
    } catch { /* No proof of the relocated target; keep the old revision. */ }
  }
  if (revision === state.revision && watch === (state.watch !== false)) return;
  const next = b.disk = { ...state, revision };
  if (watch) {
    delete next.watch;
    const base = diskBases.get(state);
    if (base) diskBases.set(next, base);
    armPoll();
  } else next.watch = false;
};
L.defvar('auto-revert-interval', 5, 'Seconds between global-auto-revert-mode\'s looks at the visited files; read when the look is armed (the mode turned on, or the first file visited).');
let poll: ReturnType<typeof setInterval> | null = null;
function armPoll() {
  if (poll !== null || !truthy(L.get('global-auto-revert-enabled'))) return;
  const s = L.get('auto-revert-interval');
  poll = setInterval(autoRevert, Math.max(1, typeof s === 'number' ? s : 5) * 1000);
}
Ed.armPoll = armPoll;
function disarmPoll() { if (poll !== null) { clearInterval(poll); poll = null; } }
/* One look at every buffer with a stamp; the number of buffers read again. The revert is an undo step of its
   own, so the look is skipped while one is still open: while a command runs (an operator waiting for its
   motion, a command waiting in the minibuffer) and, for its buffer, while an insert session is open. Taken
   into that step, the revert would be undone with it, the buffer left with the file's new stamp and older
   text, and a save would write over the other program's version without asking. While a language server watches
   files (hooks.filesChanged) the look tells what it found: a file changed, made since it was visited, gone (once,
   b.disk.gone), or back. A dirty source without a merge baseline reports the change but keeps its text. */
function autoRevert() {
  if (!truthy(L.get('global-auto-revert-enabled'))) { disarmPoll(); return 0; }
  if (E.running || E.mini) return 0;
  let looked = false, statusChanged = false, n = 0;
  const merge = Ed.hooks.mergeDisk, told = Ed.hooks.filesChanged, changes: { path: string; type: 1 | 2 | 3 }[] = [];
  const tell = (b: EdBuffer, type: 1 | 2 | 3) => { if (told) changes.push({ path: host.files!.resolve(b.file!), type }); };
  for (const b of E.buffers) {
    /* A buffer that is not a file's and follows by a look of its own (a dired listing): true when it is read
       again. */
    if (b.autoRevert) { looked = true; if (b.autoRevert(b)) n++; continue; }
    const state = b.disk;
    if (!state || state.watch === false || !b.file || b.shared || Ed.hooks.remoteFiles?.isPath(b.file)) continue;
    looked = true;
    const dirty = b.modified, base = dirty && merge ? diskBases.get(state) : undefined;
    // Ordinary dirty buffers without a merge base are not polled. A live list
    // also needs conflict/deletion status for its explicit whole-file save.
    if (dirty && !base && !globalThis.EdExcerptLists?.has(b)) continue;
    if (b.pendingUndo || Ed.hooks.inSession?.(b)) continue;
    let now: string | null;
    try { now = host.files!.stamp!(b.file); } catch (e) { continue; }
    if (now === null) {
      if (state.stamp !== null && !state.gone) {
        state.gone = statusChanged = true; tell(b, 3);
        Ed.message(`${fileLabel(b.file)} disappeared on disk; keeping its buffer`);
      }
      continue;
    }
    if (state.gone) { delete state.gone; statusChanged = true; tell(b, 1); }
    else if (now !== state.stamp && now !== state.seen && now !== state.conflict) tell(b, state.stamp === null ? 1 : 2);
    if (now === state.stamp) {
      if (state.conflict || state.seen) { delete state.conflict; delete state.seen; statusChanged = true; }
      continue;
    }
    if (now === state.seen || (dirty && now === state.conflict)) continue;
    if (dirty && !base) {
      state.conflict = now; statusChanged = true;
      Ed.message(`Cannot merge disk changes in ${fileLabel(b.file)}; local edits and disk contents kept`);
      continue;
    }
    /* A version that cannot be read is tried once; the stamp stays, so a save over it still asks. */
    let disk: (EdDecodedFile & { revision?: string; diskRevision?: EdDiskFileRevision }) | null = null, text: string | null = null;
    try {
      const files = host.files!, known = localReadCoding.get(b);
      if (files.readWithRevision) {
        const snapshot = files.readWithRevision(b.file, undefined, known);
        if ('text' in snapshot) {
          now = snapshot.diskRevision.stamp;
          if (state.revision && !sameDiskLocation(state.revision, snapshot.diskRevision)) {
            state.conflict = now; statusChanged = true;
            Ed.message(`File identity changed for ${fileLabel(b.file)}; revisit its source`);
            continue;
          }
          disk = snapshot;
        }
      } else if (files.readDisk) disk = files.readDisk(b.file, undefined, known);
      else text = Ed.Store.get(b.file);
      if (disk) {
        text = disk.text;
        if (known && disk.revision !== known.revision) localReadCoding.delete(b);
      }
    } catch (e) { /* below */ }
    if (text === null || (b.fileFormat?.binary && !disk)) {
      state.seen = now; statusChanged = true;
      continue;
    }
    const prev = b.fileFormat, ours = b.text;
    let target = text, savedText: string | undefined;
    if (base) {
      savedText = base.text.toString();
      const merged = disk?.binary || prev?.binary ? null
        : text === savedText ? ours : ours === savedText ? text : merge!(savedText, ours, text).text;
      if (merged === null) {
        state.conflict = now;
        statusChanged = true;
        Ed.message(`Disk change conflicts with edits in ${fileLabel(b.file)}`);
        continue;
      }
      target = merged;
    }
    // Keep an explicit local write coding; the saved baseline still describes the actual disk format.
    const coding = base && prev && (prev.encoding !== base.format?.encoding || prev.bom !== base.format?.bom) ? prev : undefined;
    const nextCoding = coding ?? disk;
    const codingPending = !!coding && (!disk || coding.encoding !== disk.encoding || coding.bom !== disk.bom);
    const codingOnly = b.fileCodingVersion === b.ver;
    const differentText = target !== ours;
    const differentFormat = disk && nextCoding && (!prev || nextCoding.encoding !== prev.encoding || nextCoding.bom !== prev.bom ||
      disk.eol !== prev.eol || disk.binary !== prev.binary);
    const merged = !!base && (text !== savedText || !!differentFormat);
    // A disk revision carries no occurrence identity, even when the new bytes are identical.
    if (merged) globalThis.EdExcerptLists?.release(b, true);
    Ed.releaseExcerpt(b);
    if (disk && (disk.binary || prev?.binary) && (differentText || differentFormat)) {
      Ed.withOrigin('disk', () => Ed.installDiskFile(b, disk));
    } else {
      if (differentFormat && disk && nextCoding) b.fileFormat = { encoding: nextCoding.encoding, bom: nextCoding.bom, eol: disk.eol, binary: disk.binary };
      if (differentText) {
        const before = Ed.snap(b), pin = b.pin;
        b.pin = Math.min(pin, before.ver);
        try {
          Ed.applyLineDiff(b, target, 'disk');
          Ed.recordUndo(b, before, false);
        } finally { b.pin = pin; }
      }
      if (target === text && !codingPending) {
        if (dirty || differentText) Ed.markSaved(b);
      } else if (savedText !== text) Ed.invalidateSaved(b);
    }
    if (!codingPending) b.fileCodingVersion = undefined;
    else if (codingOnly) b.fileCodingVersion = b.ver;
    recordDisk(b, now, text, disk ?? b.fileFormat, disk?.diskRevision);
    if (merged) b.disk!.merged = true;
    // A stamp-only update can also advance a dirty edit's recovery checkpoint.
    if (dirty && !differentText) Ed.withOrigin('disk', () => Ed.hooks.edited?.(b, null));
    if (differentText || differentFormat || dirty !== b.modified || merged) {
      Ed.message(dirty ? `Merged disk changes in ${fileLabel(b.file)}`
        : `Reverted ${fileLabel(b.file)}${b.fileFormat?.binary ? ' (binary, read-only)' : ''}`);
      n++;
    }
  }
  if (changes.length) told!(changes);
  if (!looked) disarmPoll();
  if (n || statusChanged) Ed.scheduleRender();
  return n;
}
defineMinorMode({ name: 'global-auto-revert-mode', global: true, pretty: 'Global Auto-Revert mode',
  doc: 'Toggle global-auto-revert-mode: unmodified buffers follow their files; standalone merges nonconflicting disk edits into modified buffers.',
  body: (on: boolean) => { if (!on) disarmPoll(); else if (E.buffers.some(b => b.autoRevert || (b.disk && b.disk.watch !== false))) armPoll(); } });
D('auto-revert-buffers', '', 'Look at the visited files and the listed directories once now, as global-auto-revert-mode does every auto-revert-interval seconds. Return the number of buffers read again (0 while a command runs, M-: included).', () => autoRevert());
/* Major modes: switching runs the mode's hooks, parents first, then after-change-major-mode-hook. */
L.defvar('after-change-major-mode-hook', NIL, 'Procedures called after a major mode command switches the current buffer’s mode.');
const majorBodies = new Map<string, SchemeValue>();
function switchMajorMode(b: EdBuffer, mode: string) {
  ensureMarkdown(mode);
  const chain = Ed.modeChain(mode).reverse();
  const save = E.current; E.current = b;
  try {
    L.call('kill-all-local-variables', []);
    b.mode = mode;
    for (const m of chain) { const body = majorBodies.get(m); if (body) L.apply(body, []); }
    for (const m of chain) L.runHook(m + '-hook');
    L.runHook('after-change-major-mode-hook');
  } finally { E.current = save; }
  return false;
}
Ed.switchMajorMode = switchMajorMode;
/* File visits load the mode's definitions. For programming modes, also run the mode as Emacs's
   set-auto-mode does, so its indent width and hooks apply before find-file-hook. */
function turnOnVisitedMode(b: EdBuffer) {
  ensureMarkdown(b.mode);
  if (Ed.modeChain(b.mode).includes('prog-mode')) switchMajorMode(b, b.mode);
}
Ed.turnOnVisitedMode = turnOnVisitedMode;
D('%define-derived-mode', 'child parent name body', 'define-derived-mode: CHILD is a major mode built on PARENT (#f for none), shown as NAME; BODY is a thunk run when it is turned on.', ([c, p, nm, body]) => {
  const child = symName(c, 'define-derived-mode'), parent = p instanceof Sym && p.name !== 'nil' ? p.name : null;
  if (parent) Ed.modeParents.set(child, parent); else Ed.modeParents.delete(child);
  if (typeof nm === 'string') Ed.MODE_NAMES[child] = nm;
  if (typeof body === 'function') majorBodies.set(child, body); else majorBodies.delete(child);
  let km = L.get(child + '-map'); if (!(km instanceof Ed.Keymap)) { km = new Ed.Keymap(child + '-map'); L.set(child + '-map', km); }
  if (parent) { let pk = L.get(parent + '-map'); if (!(pk instanceof Ed.Keymap)) { pk = new Ed.Keymap(parent + '-map'); L.set(parent + '-map', pk); } if (pk !== km) (km as EdKeymap).parent = pk as EdKeymap; }
  else (km as EdKeymap).parent = null;
  L.defvar(child + '-hook', NIL, `Procedures called when ${child} is turned on.`);
  CMD(child, '', '', `Switch the current buffer to ${typeof nm === 'string' ? nm : child} mode${parent ? `, derived from ${parent}` : ''}.`, () => switchMajorMode(cur(), child));
  return c;
});
D('derived-mode-all-parents', 'mode', 'MODE and the modes it derives from, nearest first.', ([m]) => listOf(Ed.modeChain(symName(m, 'derived-mode-all-parents')).map(n => intern(n))));
D('lisp-dialect', '[buffer]', 'The Lisp dialect BUFFER\'s major mode reads its text in: scheme, elisp, cl or clojure, or #f for none.', ([bb]) => { const d = Ed.lispDialect(Ed.toBuffer(bb === undefined ? false : bb)); return d ? intern(d) : false; });
D('derived-mode-p', '. modes', 'The first of MODES the current major mode is or derives from, or #f.', ms => { const chain = Ed.modeChain(cur().mode); for (const m of ms) if (m instanceof Sym && chain.includes(m.name)) return m; return false; });

/* The Scheme side of the forms above. */
L.evalText(`
(define-macro (defvar name . rest)
  \`(%defvar ',name ,(if (pair? rest) \`(lambda () ,(car rest)) #f) ,(if (and (pair? rest) (pair? (cdr rest))) (cadr rest) #f) #f))
(define-macro (defcustom name value . rest)
  \`(%defvar ',name (lambda () ,value) ,(if (and (pair? rest) (string? (car rest))) (car rest) #f) #f))
(define-macro (defvar-local name value . rest)
  \`(%defvar ',name (lambda () ,value) ,(if (pair? rest) (car rest) #f) #t))
(define-macro (setq-local . pairs)
  (let loop ((p pairs) (out '()))
    (if (and (pair? p) (pair? (cdr p))) (loop (cddr p) (cons \`(%set-local! ',(car p) ,(cadr p)) out)) \`(begin ,@(reverse out)))))
(define-macro (setq-default . pairs)
  (let loop ((p pairs) (out '()))
    (if (and (pair? p) (pair? (cdr p))) (loop (cddr p) (cons \`(set-default ',(car p) ,(cadr p)) out)) \`(begin ,@(reverse out)))))
(define-macro (define-minor-mode name doc . rest)
  (let loop ((r rest) (kw '()))
    (if (and (pair? r) (keyword? (car r)) (pair? (cdr r)))
        (loop (cddr r) (cons (cadr r) (cons (car r) kw)))
        \`(%define-minor-mode ',name ,doc (list ,@(reverse kw)) (lambda () #f ,@r)))))
(define-macro (define-derived-mode child parent name . rest)
  (let* ((r (if (and (pair? rest) (string? (car rest))) (cdr rest) rest))
         (r (let skip ((r r)) (if (and (pair? r) (keyword? (car r)) (pair? (cdr r))) (skip (cddr r)) r))))
    \`(%define-derived-mode ',child ',parent ,name (lambda () #f ,@r))))
`);

/* ---------- files for load, include and require (R4.10) ----------
   A path is read from the buffer visiting it, else from the host (the disk under Node), else from the
   saved files, else, for a .scm name, from the shipped files by basename: (require 'markdown) resolves
   through any load-path entry, with or without markdown.ts's edwin:scm entry. load-path starts as the
   host's: ~/.config/edwin/lisp, then the shipped scm/. */
L.S.hooks.readFile = path => {
  const vb = E.buffers.find(x => x.file === path);
  if (vb) return vb.text;
  const t = host.readFile(path);
  if (t !== null && t !== undefined) return t;
  const saved = Ed.Store.get(path);
  if (saved !== null && saved !== undefined) return saved;
  const m = /([^/]+\.scm)$/.exec(String(path));
  const c = m ? host.config(m[1]) : null;
  return c !== null && c !== undefined ? c : null;
};
L.S.hooks.modules = host.modules ?? null;
L.set('load-path', listOf(host.loadPath.slice()));

/* ---------- buffer ports (R4.4): output inserted at a marker, as edits ---------- */
D('open-buffer-output-port', 'buffer [marker]', 'An output port that inserts what is written into BUFFER at MARKER (default: the end), as edits.', ([buf, m]) => {
  const b = Ed.toBuffer(buf);
  const at = m instanceof Ed.Marker ? m : b.marker(b.rope.length, 'after');
  if (at.buffer !== b) signal('error', 'open-buffer-output-port: the marker is in another buffer', m);
  return L.S.makeOutputPort(s => {
    if (!s || at.pos === null) return;
    const p = at.pos;
    Ed.checkRO(b); Ed.editText(b, p, 0, s); b.modified = true;
    at.pos = p + s.length;   // the next write goes after this one, whatever the marker's type
  }, 'buffer ' + b.name);
});

/* ---------- frames (R9.2): headless runtimes have none, and (selected-frame) is then #f ---------- */
const toFrame = (f: SchemeValue) => (L.absent(f) || f === false ? E.frame : f instanceof Ed.Frame ? f : signal('wrong-type-argument', 'expected a frame, got', f));
D('framep', 'x', '#t if X is a frame.', ([x]) => x instanceof Ed.Frame);
alias('frame?', 'framep');
D('frame-live-p', 'x', '#t if X is a frame that has not been deleted.', ([x]) => Ed.frameLive(x));
D('selected-frame', '', 'The selected frame, or #f in a runtime with no frames.', () => E.frame || false);
D('frame-list', '', 'All live frames.', () => listOf(E.frames.slice()));
D('select-frame', 'frame', 'Make FRAME the selected frame and give it the keyboard.', ([f]) => { Ed.selectFrame(f as EdFrame); (f as EdFrame).focus(); Ed.render(); return f; });
D('delete-frame', '[frame]', 'Delete FRAME (the selected frame by default): its parts leave the page, its buffers stay.', ([f]) => { const fr = toFrame(f); if (fr) fr.destroy(); return false; });
CMD('other-frame', 'p', 'COUNT', 'Select the COUNTth next frame.', ([n]) => {
  const fs = E.frames; if (fs.length < 2) return false;
  const i = fs.indexOf(E.frame!), k = ((i + (typeof n === 'number' ? n : 1)) % fs.length + fs.length) % fs.length;
  Ed.selectFrame(fs[k]); fs[k].focus(); return false;
});
/* (make-frame el . opts): opts is a plist, (make-frame el 'buffer b 'kind "card" 'font-size 13). */
D('make-frame', 'parent-element . opts', 'Make a frame drawing into PARENT-ELEMENT, a page element, with its own windows, echo area and input. OPTS: buffer, kind (card or console), font-size.', ([el, ...rest]) => {
  if (!el || typeof el !== 'object' || !(el as HTMLElement).ownerDocument) signal('error', 'make-frame needs a page element', el);
  const o: EdMakeFrameOpts = { kind: 'console' };
  for (let i = 0; i + 1 < rest.length; i += 2) { const k = rest[i] instanceof Sym ? (rest[i] as SchemeSym).name : String(rest[i]), v = rest[i + 1]; if (k === 'buffer') o.buffer = v as EdBuffer | string; else if (k === 'kind') o.kind = (v instanceof Sym ? v.name : String(v)) as EdMakeFrameOpts['kind']; else if (k === 'font-size') o.fontSize = num(v); }
  return Ed.makeFrame(el as HTMLElement, o);
});
D('frame-buffer', '[frame]', 'The buffer shown in the selected window of FRAME.', ([f]) => { const fr = toFrame(f); return fr && fr.buffer ? fr.buffer : false; });
D('frame-kind', '[frame]', "FRAME's kind: card or console.", ([f]) => { const fr = toFrame(f); return fr ? intern(fr.kind) : false; });
D('line-top', 'frame pos', 'Pixels from the top of FRAME to the top of the drawn line holding POS, or #f when that line is not drawn (R9.12).', ([f, p]) => { const fr = toFrame(f); if (!fr || !fr.root) return false; const r = fr.lineTop(num(p) - 1); return r === null ? false : r; });
D('frame-text-size', '[PIXELS]', 'Read #(CURRENT BASELINE) logical pixels in the selected frame, or #f when controlled by the terminal. With PIXELS, set an absolute size and return the applied size (or #t if the native frame reported it).', ([px]) => {
  if (px !== undefined && (typeof px !== 'number' || Number.isNaN(px)))
    return signal('wrong-type-argument', 'Expected a size in logical pixels', px);
  const f = E.frame, font = f?.backend?.fontScale;
  if (f && font) {
    if (px === undefined) return [font.current, font.baseline];
    font.set(px, f);
    return true;
  }
  if (!f?.root) return false;
  const current = f.fontSize || parseFloat(f.root.ownerDocument.defaultView!.getComputedStyle(f.root).getPropertyValue('--text-size')) || 14;
  if (px === undefined) return [current, f.baseFontSize ?? current];
  f.baseFontSize ??= current;
  const size = Math.min(72, Math.max(6, px));
  f.setFontSize(size);
  return size;
});
CMD('ignore', '', '', 'Do nothing.', () => false);
D('frame-released-key', '', 'Key the frame releases to the containing application.', () => E.leaderKey);

/* ---------- configuration files: emacs.scm, evil.scm, ai.scm and init.scm ---------- */
/* "lazy" keeps shipped config out of the buffer list. "after-snapshot" also leaves it out of the
   native startup heap; it loads before the user's init. Markdown loads its main mode on first use. */
const CONFIG = [['emacs.scm'], ['kill-ring.scm', 'after-snapshot'], ['appearance.scm', 'lazy'], ['pickers.scm', 'lazy'], ['evil.scm'], ['evil-edit.scm', 'after-snapshot'], ['evil-registers.scm', 'lazy'], ['evil-ex-local.scm', 'after-snapshot'], ['help.scm', 'after-snapshot'], ['calc.scm', 'lazy'], ['dired-view.scm', 'lazy'], ['dired.scm', 'lazy'], ['markdown.scm', 'lazy'], ['markdown-edit.scm', 'after-snapshot'], ['prog.scm', 'lazy'], ['syntax-motion.scm', 'lazy'], ['snippets.scm', 'lazy'], ['next-error.scm', 'after-snapshot'], ['lsp.scm', 'after-snapshot'],
  ['language-symbols.scm', 'after-snapshot'], ['language-eldoc.scm', 'after-snapshot'], ['language-flymake.scm', 'after-snapshot'],
  ['language-format.scm', 'after-snapshot'], ['language-workspace.scm', 'after-snapshot'],
  ['compilation.scm', 'after-snapshot'], ['history-report.scm', 'after-snapshot'], ['jobs-report.scm', 'after-snapshot'],
  ['worktree-status.scm', 'after-snapshot'], ['worktree-jj.scm', 'after-snapshot'], ['worktree-history.scm', 'after-snapshot'],
  ['lispy.scm', 'after-snapshot'], ['ai.scm', 'lazy'], ['debug.scm', 'lazy'], ['window-commands.scm', 'after-snapshot'], ['saved-layouts.scm', 'after-snapshot'], ['cursor-commands.scm', 'after-snapshot'], ['search.scm', 'after-snapshot'], ['ex-editing.scm', 'after-snapshot'], ['init.scm']];
let deferredConfig: string[] | undefined;
const markdownConfig = 'markdown.scm', markdownMode = 'markdown-mode';
const markdownFeature = intern('markdown');
const markdownLibraries = ['notes-syntax', 'address', 'outline-headings', 'outline-folds', 'outline-edit', 'brain', 'babel', 'pi'];
let markdownLoadStarted = false;
function ensureMarkdown(mode: string) {
  if (markdownLoadStarted) return;
  for (let depth = 0; mode !== markdownMode && depth < 32; depth++) {
    const parent = Ed.modeParents.get(mode);
    if (!parent) return;
    mode = parent;
  }
  if (mode !== markdownMode) return;
  markdownLoadStarted = true;
  if (L.S.features.includes(markdownFeature)) return;
  const err = loadConfig(markdownConfig, true);
  if (err) Ed.message(err);
}
const shipped = (name: string) => host.config(name);
/* Served config does not visit the shipped sources. The buffer list and the completion word set hold
   only what the frame opened. */
let servedBoot = false;
function shippedConfig(name: string) { const c = CONFIG.find(x => x[0] === name && (x[1] || servedBoot)); return c ? shipped(name) : null; }
/* With a file system (host.files) a config name is a path in the working directory, not a saved copy: the
   shipped files are read as they are, and their buffers visit no file. */
const browserConfig = new Map<string, { text: string; revision: string }>();
let browserConfigError: string | null = null;
Ed.prepareBrowserConfig = async () => {
  const files = host.asyncFiles;
  if (!files) return;
  try {
    for (const [name] of CONFIG) {
      if (shipped(name) === null) continue;
      const saved = await files.read(`/browser/${name}`, 1024 * 1024);
      if (!saved) continue;
      const file = EdFileCodec.decode(saved.bytes);
      if (file.binary) throw new Error(`${name} is not a text file`);
      browserConfig.set(name, { text: file.text, revision: saved.revision });
    }
  } catch (e) { browserConfigError = `Could not read local configuration: ${Ed.errorText(e)}`; }
};
const savedConfig = (name: string) => host.asyncFiles ? browserConfig.get(name)?.text ?? null
  : host.files ? null : Ed.Store.get(name);
const missingConfig = (name: string) => `Missing shipped Scheme file: ${name}`;
function loadConfig(name: string, lazy?: string | boolean) {
  const saved = savedConfig(name), orig = shipped(name);
  if (orig === null) return missingConfig(name);
  const text = saved ?? orig;
  if (!lazy) {
    const b = Ed.getBufferCreate(name);
    b.text = text; b.file = host.files ? null : fileOf(name); b.modified = false; b.pt = 0;
    if (host.asyncFiles) b.browserRevision = browserConfig.get(name)?.revision ?? null;
  }
  L.call('provide', [intern(name.replace(/\.scm$/, ''))]);   // Mark as loaded before evaluating the shipped file
  try { evalText(text, `edwin:scm/${name}`); return null; }
  catch (e) {
    const why = Ed.errorText(e);
    if (saved !== null) { try { evalText(orig, `edwin:scm/${name}`); } catch (e2) { /* keep going */ } }
    return `Error in ${name}: ${why}${saved !== null ? ' (loaded the shipped version instead; M-x reset-config discards your copies)' : ''}`;
  }
}
function loadDeferredConfig() {
  if (!deferredConfig) return;
  const names = deferredConfig;
  deferredConfig = undefined;
  for (const name of names) {
    const error = loadConfig(name, true);
    if (error) Ed.message(error);
  }
}
/* R4.11: after the shipped files, the user's own init.scm (~/.config/edwin/init.scm), when the host has one. */
function loadUserInit() {
  const text = host.userConfig('init.scm');
  if (text === null || text === undefined) return null;
  try { evalText(text, '~/.config/edwin/init.scm'); return null; } catch (e) { return `Error in ~/.config/edwin/init.scm: ${Ed.errorText(e)}`; }
}
function resetConfig() {
  for (const [name] of CONFIG) {
    const orig = shipped(name);
    if (orig === null) continue;
    if (!host.files && !host.asyncFiles) Ed.Store.del(name);
    const b = Ed.getBuffer(name);
    if (b) { b.text = orig; b.pt = 0; Ed.clearUndo(b); Ed.markSaved(b); }
    evalText(orig);
  }
  Ed.message('Restored the shipped configuration'); return false;
}
CMD('reset-config', '', '', 'Restore the shipped emacs.scm, evil.scm and init.scm, forget saved copies, and evaluate them again.', () => {
  const files = host.asyncFiles;
  if (!files) return resetConfig();
  return (async () => {
    for (const [name] of CONFIG) {
      if (shipped(name) === null) continue;
      const path = `/browser/${name}`;
      if (await files.entry(path)) await files.remove(path);
      browserConfig.delete(name);
      const b = Ed.findLocalFile(path);
      if (b) { b.browserRevision = null; await globalThis.EdBrowserRecovery?.discard(b); }
    }
    return resetConfig();
  })();
});
alias('reset-init', 'reset-config');

/* ---------- startup ---------- */
const SCRATCH_NAME = '*scratch*';
L.defvar('initial-major-mode', intern(markdownMode), 'Major mode command (a symbol) for the initial *scratch* buffer.');
L.defvar('initial-scratch-message', '', 'Initial text of *scratch*, or #f to leave it empty.');

let startupScratch: { buffer: EdBuffer; ver: number; mode: string; pending: boolean };
let deferScratchMode = false;
function untouchedScratch() {
  const { buffer: b, ver, mode } = startupScratch;
  // Undoing or clearing the modified flag does not make scratch untouched.
  return b.ver === ver && !b.modified && b.mode === mode && E.buffers.includes(b);
}
function applyInitialScratchOptions() {
  if (!untouchedScratch()) return;
  const b = startupScratch.buffer;
  const mode = L.get('initial-major-mode'), message = L.get('initial-scratch-message');
  if (!(mode instanceof Sym) || typeof L.get(mode.name) !== 'function') {
    Ed.message('initial-major-mode must name a major mode command');
    return;
  }
  if (message !== false && typeof message !== 'string') {
    Ed.message('initial-scratch-message must be a string or #f');
    return;
  }
  if (b.mode !== mode.name) {
    b.mode = startupScratch.mode = mode.name;
    startupScratch.pending = true;
  }
  const text = typeof message === 'string' ? message : '';
  if (text !== b.text) {
    Ed.resetLocalText(b, new globalThis.Rope(text));
    b.pt = 0;
    startupScratch.ver = b.ver;
  }
}
Ed.applyInitialScratchOptions = applyInitialScratchOptions;
function prepareBuffer(b: EdBuffer) {
  if (b === startupScratch?.buffer) {
    if (deferScratchMode) return;
    if (startupScratch.pending) {
      startupScratch.pending = false;
      if (untouchedScratch()) {
        const saved = E.current;
        E.current = b;
        try { L.call(b.mode, []); } catch (e) { Ed.reportError(e); }
        finally { E.current = saved; }
      }
    }
  }
  ensureMarkdown(b.mode);
}
Ed.hooks.prepareBuffer = prepareBuffer;
Ed.finishStartup = () => {
  loadDeferredConfig();
  deferScratchMode = false;
  if (E.win) prepareBuffer(E.win);
};

/* Ed.boot({host, frame}) starts the editor once all core files have loaded (R9.1). The host is the one
   the core loaded with; FRAME, when given, is the frame to draw into and take keys from. With no frame
   the implicit window tree is built (headless, or a served runtime before its first card: Ed.bootServed). */
let booted = false;
function boot(opts: NonNullable<Parameters<EdApi['boot']>[0]> = {}) {
  if (booted) throw new Error('Edwin has already booted');
  if (opts.host && opts.host !== host) throw new Error('Ed.boot: a different host from the one Edwin loaded with');
  if (opts.frame && !E.frames.includes(opts.frame)) signal('wrong-type-argument', 'not a live frame', opts.frame);
  booted = true; E.booted = true; servedBoot = !!opts.served;
  deferScratchMode = !!opts.deferScratchMode;
  for (const n of ['global-map', 'minibuffer-local-map', 'scheme-mode-map', 'scheme-interaction-mode-map', 'special-mode-map', 'fundamental-mode-map', 'text-mode-map'])
    L.set(n, new Ed.Keymap(n));
  (L.get('scheme-interaction-mode-map') as EdKeymap).parent = L.get('scheme-mode-map') as EdKeymap;
  if (Ed.hooks.setup) Ed.hooks.setup();

  const msgs = Ed.getBufferCreate('*Messages*'); msgs.readOnly = true;
  const scratch = Ed.getBufferCreate(SCRATCH_NAME);
  startupScratch = { buffer: scratch, ver: scratch.ver, mode: scratch.mode, pending: true };
  const errors = [];
  if (browserConfigError) errors.push(browserConfigError);
  for (const [name, lazy] of CONFIG) {
    if (host.bootIncludes && !host.bootIncludes(name)) continue;
    if (lazy === 'after-snapshot' && opts.deferUserInit) {
      (deferredConfig ??= []).push(name);
      continue;
    }
    if (name === markdownConfig) {
      if (shipped(name) !== null) {
        L.set('markdown-mode-map', new Ed.Keymap('markdown-mode-map'));
        Ed.MODE_NAMES[markdownMode] = 'Markdown';
        L.defvar('markdown-mode-hook', NIL, 'Procedures called when Markdown mode is turned on.');
        CMD(markdownMode, '', '', 'Switch the current buffer to Markdown mode.', () => switchMajorMode(cur(), markdownMode));
        try { for (const lib of markdownLibraries) L.call('require', [intern(lib)]); }
        catch (e) { errors.push(`Error loading Markdown libraries: ${Ed.errorText(e)}`); }
      } else errors.push(missingConfig(name));
      continue;
    }
    const err = loadConfig(name, lazy || servedBoot);
    if (err) errors.push(err);
  }
  /* The host's own settings go between the shipped files and the user's init (the terminal's keys, DT1). */
  if (Ed.hooks.beforeUserInit) { try { Ed.hooks.beforeUserInit(); } catch (e) { errors.push(`Error in the host's settings: ${Ed.errorText(e)}`); } }
  /* deferUserInit: the host evaluates the user's init later, with Ed.loadUserInit() (the desktop shell boots
     into its startup snapshot first, DT1). */
  const userErr = opts.served || opts.deferUserInit ? null : loadUserInit(); if (userErr) errors.push(userErr);
  Ed.resetBuffers([scratch, ...CONFIG.filter(c => !c[1] && !servedBoot).map(([n]) => Ed.getBuffer(n)).filter(Boolean) as EdBuffer[], msgs]);
  if (opts.frame) Ed.selectFrame(opts.frame);
  E.root = new Ed.Window(scratch); E.sel = null; Ed.selectWindow(E.root);
  if (errors.length) errors.forEach(e => Ed.message(e));
  else Ed.message(savedConfig('init.scm') !== null ? 'Loaded your saved init.scm. :h shows the key reference.' : 'Welcome to Edwin. :h shows the key reference; C-z toggles Emacs keys.');
  applyInitialScratchOptions();
  if (!opts.deferUserInit && !deferScratchMode) prepareBuffer(scratch);
  if (opts.frame) wire(opts.frame);
  Ed.render();
  Ed.commandLoop();
}
Ed.boot = boot;
Ed.loadUserInit = () => {
  loadDeferredConfig();
  const err = loadUserInit();
  if (err) Ed.message(err);
  applyInitialScratchOptions();
  if (!deferScratchMode && E.win === startupScratch.buffer) prepareBuffer(E.win);
  return err;
};

/* ---------- the page's hooks and keys (section 9.3) ---------- */
/* The board leader the frame releases (R9.7): a key event whose name equals it is neither handled nor
   prevented, so the board's which-key opens. */
E.leaderKey = 'C-SPC';
Ed.setLeaderKey = name => { E.leaderKey = Ed.normKey(String(name)); return E.leaderKey; };
/* Set by the page: openPage(name) for wiki-follow and (open-card 'page ...); leaveFrame(frame) asks the
   page to take the keyboard back. Both do nothing until the page sets them. */
if (!Ed.hooks.openPage) Ed.hooks.openPage = null;
if (!Ed.hooks.leaveFrame) Ed.hooks.leaveFrame = null;
D('open-page', 'name', 'Ask the page to open the note NAME as a card (Ed.hooks.openPage); #f when no page is listening.', ([n]) => { if (!Ed.hooks.openPage) return false; Ed.hooks.openPage(str(n)); return T; });
CMD('leave-frame', '', '', 'Give the keyboard back to the page (the board), as leader then Esc does.', () => { const f = E.frame; if (f) { if (Ed.hooks.leaveFrame) Ed.hooks.leaveFrame(f); else f.blur(); } return false; });

/* ---------- browser wiring: one frame's input, mouse and menu bar ---------- */
function wire(f: EdFrame) {
  const ta = f.el('input') as HTMLTextAreaElement, frame = f.root!, root = f.el('windows')!, doc = frame.ownerDocument, win = doc.defaultView!;
  const on = <K extends keyof HTMLElementEventMap>(el: EventTarget, type: K, fn: (e: HTMLElementEventMap[K]) => void, o?: AddEventListenerOptions) => { el.addEventListener(type, fn as EventListener, o); f.listeners.push([el, type, fn, o]); };
  const focus = () => { if (doc.activeElement !== ta) ta.focus({ preventScroll: true }); };
  const bar = frame.querySelector<HTMLElement>('#touch-keys');
  const touch = frame.hasAttribute('data-touch');
  const focusHook = (name: string) => { try { L.resetOps(); L.runHook(name); } catch (e) { Ed.reportError(e); } };
  const onFocus = () => {
    /* Focus follows the textarea: the frame becomes the selected one, and a minibuffer left open in another
       frame is abandoned (one command loop serves every frame). */
    const prev = E.frame;
    if (prev && prev !== f && prev.mini) { prev.mini.done = { quit: true }; Ed.wakeInput(); }
    if (E.frames.includes(f)) Ed.selectFrame(f);
    f.focused = true; focusHook('focus-in-hook'); Ed.frameEvent('focus', f); Ed.render();
  };
  on(ta, 'focus', onFocus);
  let compositionToken: object | undefined;
  let ximCommit = false;
  on(ta, 'blur', () => { compositionToken = undefined; f.focused = false; focusHook('focus-out-hook'); Ed.frameEvent('blur', f); Ed.render(); });
  let composing = false, leaderSaid = false;
  const ctrl = touch ? bar?.querySelector<HTMLButtonElement>('[data-modifier="ctrl"]') : null;
  const meta = touch ? bar?.querySelector<HTMLButtonElement>('[data-modifier="meta"]') : null;
  const pressed = (btn: HTMLButtonElement | null | undefined) => btn?.getAttribute('aria-pressed') === 'true';
  const clearModifiers = () => { ctrl?.setAttribute('aria-pressed', 'false'); meta?.setAttribute('aria-pressed', 'false'); };
  const send = (e: EdKeyEvent, event?: Event) => {
    const stickyCtrl = pressed(ctrl), stickyMeta = pressed(meta);
    const k = Ed.keyName(stickyCtrl || stickyMeta ? {
      key: e.key, code: e.code || (/^[a-z]$/i.test(e.key) ? 'Key' + e.key.toUpperCase() : undefined),
      ctrlKey: e.ctrlKey || stickyCtrl, altKey: e.altKey || stickyMeta, shiftKey: e.shiftKey, metaKey: e.metaKey,
      getModifierState: e.getModifierState?.bind(e),
    } : e);
    if (!k) return false;
    if (stickyCtrl || stickyMeta) clearModifiers();
    if (k === E.leaderKey) {
      if (!leaderSaid && k === 'C-SPC' && !E.mini) { leaderSaid = true; Ed.message('C-SPC is the board leader; C-@ sets the mark'); Ed.render(); }
      return true;   // released: not handled, not prevented (R9.7)
    }
    if (k === 'C-v' && Ed.hooks.nativePaste && Ed.hooks.nativePaste()) return true;
    event?.preventDefault();
    Ed.feedKey(k, event?.isTrusted, f);
    return true;
  };
  const softKey = (key: string, ctrlKey = false, altKey = false, event?: Event) => send({ key, ctrlKey, altKey, shiftKey: /^[A-Z]$/.test(key), metaKey: false }, event);
  on(ta, 'keydown', e => {
    if (composing || e.isComposing) return;
    // X11 Compose can give Chromium just a Compose release and a nameless
    // placeholder keydown. Let the browser deliver the actual committed text.
    ximCommit = e.key === '\0' && !e.code;
    if (ximCommit) return;
    compositionToken = undefined;
    send(e, e);
  });
  on(ta, 'keyup', e => {
    if (!composing && e.key === 'Compose') compositionToken = e.isTrusted ? Ed.confirmationToken(f) : undefined;
  });
  on(ta, 'beforeinput', e => {
    if (composing || e.isComposing) return;
    const key = e.inputType === 'deleteContentBackward' ? 'Backspace' :
      e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph' ? 'Enter' : null;
    if (!key) return;
    e.preventDefault();
    if (pressed(ctrl) || pressed(meta)) softKey(key);
    else Ed.feedKey(key === 'Backspace' ? 'DEL' : 'RET', false, f);
  });
  let warnedClipboardEncoding = false;
  const feedText = (v: string, typed = false) => {
    for (const ch of v) {
      if ((pressed(ctrl) || pressed(meta)) && softKey(ch === '\n' ? 'Enter' : ch === '\t' ? 'Tab' : ch)) continue;
      Ed.feedKey(ch === ' ' ? 'SPC' : ch === '\n' ? 'RET' : ch === '\t' ? 'TAB' : ch, typed, f);
    }
  };
  /* IME composition (Q5): the intermediate values stay in the textarea; the composed text is fed once at
     compositionend. */
  on(ta, 'compositionstart', e => {
    composing = true; ximCommit = false; ta.value = '';
    compositionToken = e.isTrusted ? Ed.confirmationToken(f) : undefined;
  });
  on(ta, 'compositionend', e => {
    composing = false;
    const v = e.data ?? ta.value;
    const typed = e.isTrusted && !!compositionToken && compositionToken === Ed.confirmationToken(f) &&
      e.data === v && /^.$/su.test(v);
    compositionToken = undefined; ta.value = '';
    if (v) feedText(v, typed);
  });
  on(ta, 'input', e => {
    if (composing || (e && (e as InputEvent).isComposing)) return;
    const v = ta.value; ta.value = '';
    const input = e as InputEvent;
    const typed = input.isTrusted && input.inputType === 'insertText' && input.data === v && /^.$/su.test(v) &&
      (!ximCommit || !!compositionToken && compositionToken === Ed.confirmationToken(f));
    ximCommit = false; compositionToken = undefined;
    feedText(v, typed);
  });
  on(ta, 'paste', e => {
    e.preventDefault();
    const s = e.clipboardData && e.clipboardData.getData('text/plain');
    if (!s) return;
    E.pasteText = s.toWellFormed();
    if (!warnedClipboardEncoding && E.pasteText !== s) {
      warnedClipboardEncoding = true;
      Ed.message('Clipboard text contained malformed Unicode; replaced invalid characters');
    }
    Ed.feedKey('<cmd:clipboard-yank>', false, f);
  });
  let dragFrom: number | null = null, dragWin: EdWindow | null = null;
  globalThis.EdWidgets?.wire(f, root);
  const pointAt = (e: MouseEvent, takeFocus: boolean) => {
    if (takeFocus) focus();
    if (E.frames.includes(f) && E.frame !== f) Ed.selectFrame(f);
    if (E.mini) return;
    const w = Ed.windowAt(e.clientX, e.clientY);
    if (!w) return;
    if (w !== E.sel) { Ed.selectWindow(w); }
    const cursors = e.altKey && globalThis.EdCursors;
    const p = Ed.posFromPoint(e.clientX, e.clientY, w, !!cursors);
    if (p === null) { Ed.render(); return; }
    const b = w.buffer;
    if (b.excerptList) Ed.invalidateInputTarget();
    if (E.isearch) E.isearch = null;
    if (cursors) {
      cursors.toggle(w, p); Ed.render(); return;
    }
    /* The hook gets the event too (modifier keys, the button); older two-argument hooks ignore it. */
    if (Ed.hooks.mouseDown) Ed.hooks.mouseDown(b, p, e);
    else { b.pt = p; b.markActive = false; }
    Ed.frameEvent('point', f, b); Ed.render();
    return { w, p };
  };
  const selectTo = (w: EdWindow, from: number, p: number) => {
    const b = w.buffer;
    if (Ed.hooks.mouseDrag) Ed.hooks.mouseDrag(b, from, p);
    else { b.mark = from; b.pt = p; b.markActive = p !== from; }
    Ed.render();
  };
  on(root, 'mousedown', e => {
    if (e.button !== 0 || e.shiftKey || (e.target as Element).closest('.ed-widget')) return;
    e.preventDefault();
    const hit = pointAt(e, true);
    dragFrom = hit?.p ?? null; dragWin = hit?.w ?? null;
  });
  on(win, 'mousemove', e => {
    if (dragFrom === null || !(e.buttons & 1) || dragWin !== E.sel || E.frame !== f) return;
    const p = Ed.posFromPoint(e.clientX, e.clientY, dragWin!);
    if (p !== null) selectTo(dragWin!, dragFrom, p);
  });
  on(win, 'mouseup', () => { dragFrom = null; dragWin = null; });
  if (touch) {
    type Gesture = { id: number; x: number; y: number; w: EdWindow; b: EdBuffer; mode: 'tap' | 'scroll' | 'select'; anchor: number; timer: number };
    let gesture: Gesture | null = null;
    const cancelGesture = () => { if (gesture) win.clearTimeout(gesture.timer); gesture = null; };
    // A second finger can land anywhere. Don't commit a pending tap or start a selection during a pinch.
    on(win, 'pointerdown', e => { if (e.pointerType === 'touch' && !e.isPrimary) cancelGesture(); }, { capture: true });
    on(root, 'pointerdown', e => {
      if (e.pointerType !== 'touch' || !e.isPrimary || (e.target as Element).closest('.ed-widget')) return;
      if (!(e.target as Element).closest('.text')) return;
      const w = Ed.windowAt(e.clientX, e.clientY);
      if (!w) return;
      e.preventDefault(); // No compatibility mousedown (which would focus the input during a drag).
      root.setPointerCapture(e.pointerId);
      cancelGesture();
      const g: Gesture = { id: e.pointerId, x: e.clientX, y: e.clientY, w, b: w.buffer, mode: 'tap', anchor: 0, timer: 0 };
      gesture = g;
      g.timer = win.setTimeout(() => {
        if (E.frame !== f || E.mini || g.w.buffer !== g.b) return;
        const hit = pointAt(e, false);
        if (!hit || hit.w !== g.w || !g.b.rope.length) return;
        g.mode = 'select'; g.anchor = g.b.pt;
        // Evil's Visual region includes point. Ordinary regions end before point.
        selectTo(g.w, g.anchor, g.anchor);
        if (!g.b.markActive) {
          const next = g.anchor + ((g.b.rope.codePointAt(g.anchor) ?? 0) > 0xffff ? 2 : 1);
          if (next <= g.b.rope.length) selectTo(g.w, g.anchor, next);
          else if (g.anchor) {
            const prev = g.anchor - 1;
            selectTo(g.w, g.anchor, prev > 0 && /^[\uDC00-\uDFFF]$/.test(g.b.rope.charAt(prev)) ? prev - 1 : prev);
          }
        }
      }, 500);
    });
    on(root, 'pointermove', e => {
      const g = gesture;
      if (!g || g.id !== e.pointerId) return;
      if (g.w.buffer !== g.b || E.frame !== f) { cancelGesture(); return; }
      if (g.mode === 'tap') {
        if (Math.hypot(e.clientX - g.x, e.clientY - g.y) < 8) return;
        win.clearTimeout(g.timer); g.mode = 'scroll';
      }
      if (g.mode === 'select') {
        if (E.mini || E.sel !== g.w) { cancelGesture(); return; }
        const r = g.w.view!.getBoundingClientRect();
        const p = Ed.posFromPoint(Math.max(r.left, Math.min(e.clientX, r.right - 1)), Math.max(r.top, Math.min(e.clientY, r.bottom - 1)), g.w);
        if (p !== null) selectTo(g.w, g.anchor, p);
      } else {
        const lh = Ed.metrics(g.w).lh, lines = Math.trunc((g.y - e.clientY) / lh);
        if (lines) { g.y -= lines * lh; scrollBrowserWindow(g.w, lines); }
        if (g.w.view!.classList.contains('nowrap')) g.w.view!.scrollLeft += g.x - e.clientX;
        g.x = e.clientX;
      }
    });
    on(root, 'pointerup', e => {
      const g = gesture;
      if (!g || e.pointerId !== g.id) return;
      cancelGesture();
      if (g.mode === 'tap') pointAt(e, true);
    });
    for (const type of ['pointercancel', 'lostpointercapture'] as const) {
      on(root, type, e => { if (gesture?.id === e.pointerId) cancelGesture(); });
    }
    on(root, 'contextmenu', e => {
      if (!(e.target as Element).closest('.ed-widget') && (gesture || ('pointerType' in e && e.pointerType === 'touch'))) e.preventDefault();
    });

    if (bar) on(bar, 'click', e => {
      const btn = (e.target as Element).closest<HTMLButtonElement>('button');
      if (!btn) return;
      focus();
      if (btn === ctrl || btn === meta) { btn.setAttribute('aria-pressed', String(!pressed(btn))); return; }
      const key = btn.dataset.touchKey, chord = btn.dataset.chord;
      if (!key) return;
      if (chord || key === 'Escape') clearModifiers();
      softKey(key, chord === 'ctrl', chord === 'meta', e);
    });
    on(frame, 'mousedown', e => {
      if ((e.target as Element).closest('#touch-keys, .miniline, button.cand, button.wk')) e.preventDefault();
    });
    on(frame, 'click', e => {
      const target = e.target as Element;
      const row = target.closest<HTMLButtonElement>('button[data-pick]');
      if (row) {
        const list = row.closest('.corfu') ? E.corfu : E.mini;
        if (!list || E.frame !== f) return;
        list.index = Number(row.dataset.pick);
        focus(); Ed.feedKey('RET');
        return;
      }
      const key = target.closest<HTMLButtonElement>('button.wk')?.dataset.whichKey;
      if (key !== undefined) { focus(); Ed.feedKey(key); return; }
      const line = target.closest('.miniline');
      if (!line || !E.mini) return;
      const mb = line.querySelector('.mb')!;
      const caret = doc.caretPositionFromPoint?.(e.clientX, e.clientY);
      const range = caret ? null : doc.caretRangeFromPoint?.(e.clientX, e.clientY);
      const node = caret?.offsetNode ?? range?.startContainer;
      const off = caret?.offset ?? range?.startOffset ?? 0;
      const span = (node?.nodeType === 3 ? node.parentElement : node as Element | undefined)?.closest<HTMLElement>('[data-o]');
      if (span && mb.contains(span)) {
        const b = E.minibuf;
        b.pt = Math.min(b.rope.length, Number(span.dataset.o) + (node?.nodeType === 3 ? Math.min(off, Number(span.dataset.len ?? off)) : 0));
      }
      focus(); Ed.render();
    });
  }
  on(frame, 'mousedown', e => {
    if (!root.contains(e.target as Node) && !(e.target as Element).closest(touch ? 'button, .miniline' : 'button')) { e.preventDefault(); focus(); }
  });
  const echo = f.el('echo')!;
  on(echo, 'mousedown', e => { if ((e.target as Element).closest('[data-prompt-key]')) e.preventDefault(); });
  on(echo, 'click', e => {
    const key = (e.target as Element).closest<HTMLElement>('[data-prompt-key]')?.dataset.promptKey;
    if (key) { focus(); Ed.feedKey(key, e.isTrusted, f); }
  });
  for (const btn of frame.querySelectorAll<HTMLElement>('[data-key], [data-cmd]')) {
    on(btn, 'mousedown', e => e.preventDefault());
    on(btn, 'click', () => {
      focus();
      if (btn.dataset.key) for (const k of Ed.kbd(btn.dataset.key).split(' ')) Ed.feedKey(k);
      else Ed.feedKey('<cmd:' + btn.dataset.cmd + '>');
    });
  }
  if (f.legacy) {
    if (doc.activeElement === ta) onFocus(); // Focus arrived before boot installed the listener.
    else focus();
  }
}
Ed.hooks.wireFrame = wire;
function scrollBrowserWindow(w: EdWindow, lines: number) {
  if (!globalThis.EdSideDiff?.scroll(w, lines)) {
    Ed.scrollWindow(w, lines);
    const sel = E.frame && E.frame.sel === w;
    const b = w.buffer, l = Ed.lineNoB(b, sel ? b.pt : w.pt), l1 = Ed.lineNoB(b, w.start), l2 = l1 + (w.rows || 20) - 1;
    if (sel && !E.mini && (l < l1 || l > l2)) { b.pt = Ed.lineStartB(b, l < l1 ? l1 : l2); if (Ed.hooks.clampPoint) Ed.hooks.clampPoint(b); }
  }
  Ed.frameRender();
}
/* Wheel scrolling of a window, wired once per window element when it is made (every frame). */
Ed.hooks.wireWindow = w => {
  let acc = 0, queued = false;
  w.view!.addEventListener('wheel', e => {
    e.preventDefault();
    acc += e.deltaMode === 1 ? e.deltaY * 20 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
    if (!queued) { queued = true; host.nextFrame(() => {
      queued = false; const lh = Ed.metrics(w).lh; const lines = Math.trunc(acc / lh); if (!lines) return; acc -= lines * lh;
      scrollBrowserWindow(w, lines);
    }); }
  }, { passive: false });
};
})();
