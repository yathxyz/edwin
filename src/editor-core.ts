/* Lmacs editor core: buffers, keymaps, the command loop, the minibuffer, undo and redisplay.
   Keys go into a queue; one sequential loop reads them, as in Emacs. Commands that need
   more input (operators, the minibuffer, isearch) read the next key from the same queue,
   so keyboard macros and repeat can push keys back in front of it. */
(function () {
'use strict';
/* editor-core's own types: the moved markers of an edit, redisplay's lines, options and
   caches, and the fields the core keeps on page elements. */
type EcMoved = [m: EdMarker | EdTempMarker, pos: number, dead: boolean, to: number][];
type EcLexInfo = { dirty?: boolean };
type EcLineBoth = { html: string; runs: EdRun[] };
type EcLineVal = string | EdRun[] | EcLineBoth;
type EcLineCache = Map<string, EcLineVal> & { names?: string[] };
type EcLine = { o: number; n: number | null; cl: boolean; html: string | undefined; pulse: boolean; runs?: EdRun[]; text?: string; end?: number };
type EcDiffLine = EcLine & { tone?: SideDiffTone };
type EcRendered = EcLine[] & { seg?: string; cache?: Map<string, EcLineVal> | null; hasWidgets?: boolean };
type EcLexSeg = { cls: ArrayLike<number>; names: string[] };
type EcPulse = { b: EdBuffer; ls: number };
interface EcRenderOpts extends EdRenderOpts {
  active?: boolean; numbers?: 'relative' | 'absolute' | null; cursorClass?: string; onChar?: boolean;
  current?: [number, number] | null; isearch?: EdIsearch | null; search?: EdSearchPaint; avy?: Map<number, string> | null; pulse?: number; cache?: Map<string, EcLineVal> | null;
  unfolded?: boolean; phantom?: boolean; diffWords?: Map<number, readonly number[]>;
  widgetFrame?: EdFrame;
  excerptCols?: number;
}
interface EcWindowState extends EdWindowState { opts: EcRenderOpts }
interface EcMetrics extends EdMetrics { sgen: number; ch: number; mono: boolean; padT: number; padX: number; nowrap: boolean; cw0: number; oh0: number; ow0: number; cw: number; top: number; oh: number }
type EcView = HTMLElement & { _win?: EdWindow; _buf?: EdBuffer; _lines?: EcRendered; _hasInlineAssets?: boolean; _hasInlineGhost?: boolean; _hasWidgets?: boolean };
type EcLineEl = HTMLElement & { _o?: number; _end?: number; _h?: string; _cn?: string; _n?: number | null };
type EcTextEl = HTMLElement & { _t?: string; _st?: string; _hid?: boolean };
type EcEcho = HTMLElement & { _e?: string; _eh?: boolean; _dirty?: boolean; _h?: number };
const L: LispApi = globalThis.L;
const { intern, NIL, signal, pr, arr, listOf, truthy, SchemeError, Sym } = L;
/* The host (host-browser.ts or host-node.cts) is everything the core needs from where it runs. */
const host: EdHost = globalThis.EdHost;
if (!host) throw new Error('Edwin needs a host: load host-browser.js or host-node.js first');
const hooks: EdHooks = {};

/* ---------- file store: the host's storage, under its own prefix ---------- */
/* A host with a file system (host.files: the desktop shell, DT1) keeps files there instead: NAME is a path,
   read gives the text or null, write throws when the file cannot be written, list names the files that
   completion offers. While a language server watches files (hooks.filesChanged, lsp.ts), a write there is told
   as the file made or changed, and a removal of a file that was there as it deleted. */
const PFX = 'lmacs:file:';
const savedRevisions = new Map<string, number>();
let nextSavedRevision = 0;
const Store = {
  revision(n: string) { return savedRevisions.get(n) ?? 0; },
  get(n: string) { return host.files ? host.files.read(n) : host.storage.get(PFX + n); },
  set(n: string, v: string, format?: EdFileFormat) {
    if (!host.files) {
      if (host.storage.set(PFX + n, v) === false) return false;
      savedRevisions.set(n, ++nextSavedRevision); return true;
    }
    const told = hooks.filesChanged, had = told ? host.files.exists(n) : true;
    host.files.write(n, v, format);
    if (told) told([{ path: host.files.resolve(n), type: had ? 2 : 1 }]);
    return true;
  },
  del(n: string) {
    if (!host.files) { host.storage.remove(PFX + n); savedRevisions.delete(n); return; }
    const told = hooks.filesChanged, had = !!told && host.files.exists(n);
    host.files.remove(n);
    if (told && had) told([{ path: host.files.resolve(n), type: 3 }]);
  },
  list() { return host.files ? host.files.list() : host.storage.keys().filter(k => k.startsWith(PFX)).map(k => k.slice(PFX.length)).sort(); },
  savedName(key: string) { return key.startsWith(PFX) ? key.slice(PFX.length) : null; },
};

let checkedTransaction: LocalTextTransaction | undefined;
/* ---------- buffers ---------- */
let wake: (() => void) | null = null;
/* The reader parked on wake, from parking until it runs again. Only one reader may hold it: a second reader would
   overwrite wake and strand the first, which for the command loop stops the editor. */
interface KeyReader extends EdKeyReaderClass { hide?: () => void; raw?: boolean; refused?: boolean }
let keyReader: KeyReader | null = null;
interface Buffer extends EdBuffer { _mark: EdMarker; _marks: Map<string, EdMarker>; _lv: number; _history?: LocalHistory; _logUnits: number }
const excerptCommands = new WeakMap<EdBuffer, EcExcerptCommand>();
interface PointRow { start: number; end: number }
class Buffer {
  declare static count: number | undefined;
  private _mode: string;
  private _evilState: EdEvilState | undefined;
  private point = 0;
  private dirty = false;
  dirtyGeneration = 0;
  private label = '';
  private path: string | null = null;
  private baseline?: EdBuffer['disk'];
  private diskIdentity: string | null = null;
  private visitIdentityOverride: string | null = null;
  get fileVisitIdentity() { return this.visitIdentityOverride ?? this.diskIdentity; }
  setFileVisitIdentity(identity: string | null) {
    const previous = this.fileVisitIdentity;
    this.visitIdentityOverride = identity;
    fileVisitIndex(this, this.path, previous, this.path, this.fileVisitIdentity);
  }
  get name() { return this.label; }
  set name(next: string) { reindex(this, byLabel, this.label, next); this.label = next; }
  get file() { return this.path; }
  set file(next: string | null) {
    if (next === this.path) return;
    reindex(this, byPath, this.path, next);
    fileVisitIndex(this, this.path, this.fileVisitIdentity, next, null);
    this.diskIdentity = this.visitIdentityOverride = null;
    this.path = next;
  }
  get disk() { return this.baseline; }
  set disk(next: EdBuffer['disk']) {
    reindex(this, byLocation, this.baseline?.revision?.parent, next?.revision?.parent);
    const previous = this.fileVisitIdentity;
    this.baseline = next;
    this.diskIdentity = next?.revision?.kind === 'file' ? next.revision.identity : null;
    fileVisitIndex(this, this.path, previous, this.path, this.fileVisitIdentity);
  }
  get modified() { return this.dirty; }
  set modified(value: boolean) { if (value !== this.dirty) { this.dirty = value; this.dirtyGeneration++; } }
  declare private pointRows?: WeakMap<EdWindow, PointRow>;
  get pt() { return this.point; }
  set pt(p: number) {
    checkedTransaction?.coordinates(this);
    if (this.pointRows && p !== this.point) {
      const win = (E.frame ?? E.implicit).sel;
      if (win) {
        const row = this.pointRows.get(win);
        if (row && !(p >= row.start && p < row.end)) this.pointRows.delete(win);
      }
    }
    this.point = p;
  }
  // An opt-in witness, not a command-end sample: moving away and back in
  // the same Scheme command must not revive it. Store no token or callback.
  trackRow(win: EdWindow, start: number, end: number) {
    const rows = this.pointRows ??= new WeakMap(), previous = rows.get(win);
    const row = previous?.start === start && previous.end === end ? previous : { start, end };
    if (row !== previous) rows.set(win, row);
    return () => rows.get(win) === row;
  }
  keyModeVersion = 0;
  get mode() { return this._mode; }
  set mode(value: string) {
    if (value !== this._mode) { this._mode = value; this.keyModeVersion++; wakeUp(); }
  }
  get evilState() { return this._evilState; }
  set evilState(value: EdEvilState | undefined) {
    if (value !== this._evilState) { this._evilState = value; this.keyModeVersion++; wakeUp(); }
  }
  constructor(name: string, ownsText = true) {
    this.id = Buffer.count = (Buffer.count || 0) + 1;
    /* The text lives in a rope; every change is logged as a delta (VER, POS, DEL, INS) so caches,
       undo and the worker mirrors can follow it without keeping copies of the whole text. */
    if (ownsText) this.rope = new globalThis.Rope('');
    this.ver = 0; this.log = []; this.pin = Infinity;
    this._logUnits = 0;
    /* Markers (R6.11): every position that must follow edits, in one set that shiftMarkers moves.
       Plain { pos } objects in it (temps) are before markers. Point is an after marker, kept as a number. */
    this.markers = new Set(); this.temps = this.markers;
    this._mark = this.marker(null); this._marks = new Map(); this.locals = null;
    this.name = name; this.pt = 0; this.markActive = false;
    this._mode = modeFor(name); this.file = null; this.modified = false; this.readOnly = false;
    this.pendingUndo = null; this.scroll = 0;
    this.visual = null; this.evilState = undefined; this._lv = -1; this._lc = null;
  }
  marker(pos: number | null, type?: 'before' | 'after') {
    checkedTransaction?.coordinates(this);
    const m = new Marker(this, pos, type);
    this.markers.add(m);
    const d = markerDraft(this);
    if (d) (d.markerBindings ??= new Map()).set(m, null);
    return m;
  }
  /* The mark is a before marker; b.mark reads and sets its position (null when unset). */
  get mark() { return this._mark.pos; }
  set mark(v: number | null) { checkedTransaction?.coordinates(this); this._mark.pos = v === null || v === undefined ? null : v; }
  /* Evil's marks: a table of before markers, read and written as positions (b.marks[k] = pos). */
  get marks() { return this._marksView || (this._marksView = marksView(this)); }
  set marks(o: Record<string, number | undefined>) {
    checkedTransaction?.coordinates(this);
    for (const m of this._marks.values()) this.markers.delete(m);
    this._marks.clear(); for (const k in o) this.marks[k] = o[k];
  }
  /* The whole text as one string (built once per change, then cached). Hot paths read the rope. */
  get text() { return this.rope.toString(); }
  set text(v: string) { setText(this, String(v)); }
  __print() { return '#<buffer ' + this.name + '>'; }
  get __type() { return 'buffer'; }
}
/* A marker: a position in a buffer that follows its edits, with an insertion type (R6.11). A before
   marker stays before text inserted at it; an after marker advances past it. A released marker
   (set-marker m #f) points nowhere and is no longer moved. */
interface Marker extends EdMarker {}
class Marker {
  binding = 0;
  private bias: 'before' | 'after' = 'before';
  get type() { return this.bias; }
  set type(value: 'before' | 'after') { if (this.buffer) checkedTransaction?.coordinates(this.buffer); this.bias = value; }
  constructor(buffer: EdBuffer | null, pos: number | null, type?: 'before' | 'after') { this.buffer = buffer; this.pos = pos; this.type = type === 'after' ? 'after' : 'before'; }
  set(buffer: EdBuffer | null, pos: number | null) {
    if (this.buffer) checkedTransaction?.coordinates(this.buffer);
    if (buffer) checkedTransaction?.coordinates(buffer);
    trackDraftMarker(this, buffer);
    this.binding++;
    if (this.buffer && (this.buffer !== buffer || pos === null)) this.buffer.markers.delete(this);
    this.buffer = pos === null ? null : buffer; this.pos = pos;
    if (this.buffer) this.buffer.markers.add(this);
    return this;
  }
  release() { this.set(null, null); }
  __print() { return this.buffer && this.pos !== null ? `#<marker at ${this.pos + 1} in ${this.buffer.name}>` : '#<marker in no buffer>'; }
  get __type() { return 'marker'; }
}
function marksView(b: Buffer): Record<string, number | undefined> {
  const t = b._marks;
  return new Proxy(Object.create(null), {
    get: (_, k: string) => { const m = typeof k === 'string' ? t.get(k) : undefined; return m ? m.pos : undefined; },
    set: (_, k: string, v) => {
      checkedTransaction?.coordinates(b);
      if (inBufferEditPlan(b)) editReplay!.marks.add(k);
      let m = t.get(k); if (!m) { m = b.marker(v); t.set(k, m); } else m.pos = v;
      return true;
    },
    deleteProperty: (_, k: string) => {
      checkedTransaction?.coordinates(b);
      if (inBufferEditPlan(b)) editReplay!.marks.add(k);
      const m = t.get(k); if (m) { b.markers.delete(m); t.delete(k); } return true;
    },
    has: (_, k: string) => t.has(k),
    ownKeys: () => [...t.keys()],
    getOwnPropertyDescriptor: (_, k: string) => (t.has(k) ? { value: t.get(k)!.pos, writable: true, enumerable: true, configurable: true } : undefined),
  });
}
function modeFor(name: string): string {
  if (hooks.modeFor) { const m = hooks.modeFor(name); if (m) return m; }
  if (name === '*scratch*') {
    const mode = L.get('initial-major-mode');
    if (mode instanceof Sym) return mode.name;
  }
  if (/\.(scm|ss|sld)$/.test(name)) return 'scheme-mode';
  if (/^\*(Help|Buffer List|Messages|Registers|Marks)\*$/.test(name)) return 'special-mode';
  return 'fundamental-mode';
}
const MODE_NAMES: Record<string, string> = { 'scheme-interaction-mode': 'Scheme Interaction', 'scheme-mode': 'Scheme', 'fundamental-mode': 'Fundamental', 'special-mode': 'Special', 'minibuffer-mode': 'Minibuffer', 'text-mode': 'Text' };
/* The Lisp dialect of a buffer, by its major mode or the nearest mode it derives from: the lexer, the bracket
   guard, the list motions and the indenter read Lisp code in these and in no other buffer. Racket is read as Scheme.
   The modes besides Scheme's are scm/prog.scm's. */
type LispDialect = 'scheme' | 'elisp' | 'cl' | 'clojure';
const LISP_DIALECTS: Record<string, LispDialect> = {
  'scheme-mode': 'scheme', 'scheme-interaction-mode': 'scheme', 'minibuffer-mode': 'scheme', 'racket-mode': 'scheme',
  'emacs-lisp-mode': 'elisp', 'lisp-mode': 'cl', 'clojure-mode': 'clojure' };
function lispDialect(b: EdBuffer): LispDialect | null {
  for (let m: string | undefined = b.mode, n = 0; m && n < 33; m = modeParents.get(m), n++)
    if (Object.prototype.hasOwnProperty.call(LISP_DIALECTS, m)) return LISP_DIALECTS[m];
  return null;
}
const isLisp = (b: EdBuffer) => lispDialect(b) !== null;

// The list supplies MRU order; membership must not depend on scanning it.
const bufferOrder: EdBuffer[] = [], liveBuffers = new Set<EdBuffer>();
const bufferLive = (b: EdBuffer) => liveBuffers.has(b);
type Owners = Map<string, Set<EdBuffer>>;
const byLabel: Owners = new Map(), byPath: Owners = new Map(), byLocation: Owners = new Map();
const byFileIdentity: Owners = new Map(), uncheckedVisits = new Set<EdBuffer>();
let uncheckedVisitGeneration = 0;
function fileVisitIndex(b: EdBuffer, oldFile: string | null, old: string | null,
    file: string | null, identity: string | null) {
  if (!bufferLive(b)) return;
  const before = oldFile && old, after = file && identity;
  reindex(b, byFileIdentity, before, after);
  const unchecked = !!file && after === null;
  if (unchecked !== uncheckedVisits.has(b) || (unchecked && oldFile !== file)) {
    if (unchecked) uncheckedVisits.add(b); else uncheckedVisits.delete(b);
    uncheckedVisitGeneration++;
  }
}
function fileVisitConflict(path: string, identity: string, except: EdBuffer | null) {
  const named = byPath.get(path), physical = byFileIdentity.get(identity);
  if (named) for (const b of named) if (b !== except) return true;
  if (physical) for (const b of physical) if (b !== except) return true;
  return false;
}
function reindex(b: EdBuffer, index: Owners, before?: string | null, after?: string | null) {
  if (before === after || !bufferLive(b)) return;
  if (before != null) {
    const old = index.get(before);
    if (old?.delete(b) && !old.size) index.delete(before);
  }
  if (after != null) {
    let group = index.get(after); if (!group) index.set(after, group = new Set());
    group.add(b);
  }
}
function membership(b: EdBuffer, add: boolean) {
  const member = (index: Owners, key?: string | null) => reindex(b, index, add ? null : key, add ? key : null);
  member(byLabel, b.name); member(byPath, b.file); member(byLocation, b.disk?.revision?.parent);
  const identity = (b as Buffer).fileVisitIdentity;
  if (add) fileVisitIndex(b, null, null, b.file, identity);
  else fileVisitIndex(b, b.file, identity, null, null);
}
function bufferAtFile(path: string, shared: boolean, except?: EdBuffer, diskLocation?: string) {
  const match = (group?: Set<EdBuffer>) => {
    if (group) for (const b of group) if (b !== except && !!b.shared === shared) return b;
    return null;
  };
  return match(byPath.get(path)) ?? (diskLocation ? match(byLocation.get(diskLocation)) : null);
}
function registerBuffer(b: EdBuffer) { bufferOrder.push(b); liveBuffers.add(b); membership(b, true); }
function unregisterBuffer(b: EdBuffer) {
  checkedTransaction?.refuse('Cannot kill a buffer inside a checked change hook');
  membership(b, false);
  sideUndo.delete(b);
  if (liveBuffers.delete(b)) bufferOrder.splice(bufferOrder.indexOf(b), 1);
}
function resetBuffers(next: EdBuffer[]) {
  bufferOrder.length = 0; liveBuffers.clear(); byLabel.clear(); byPath.clear(); byLocation.clear();
  byFileIdentity.clear(); uncheckedVisits.clear(); uncheckedVisitGeneration++;
  for (const b of next) registerBuffer(b);
}

/* E.headless: no page to draw on (edwind, tests), as the host says. Redisplay and the browser wiring are
   then skipped, and everything else runs as in the page. */
const E = {
  headless: !!host.headless, host, frames: [], frame: null,
  buffers: bufferOrder, win: null, current: null as unknown as EdBuffer,
  history: [], pendingKeys: '',
  prefixArg: null, keepPrefix: false, uArg: false, uDigits: null, depth: 0,
  lastCommand: false, thisCommand: false, thisKeys: '', killRing: [], killIdx: 0,
  isearch: null, cursorGoal: null, cmdSeq: 0, startError: null,
  inhibitRO: false, pasteText: '', timers: new Map(), suppressUndo: false, noUndo: false, running: 0,
} as Partial<EdState> as EdState;

// Only the shared ring belongs to savehist or the desktop clipboard.
const privateYanks = new WeakMap<EdBuffer, EdYankState>();
function isolateYanks(b: EdBuffer) {
  if (!privateYanks.has(b)) privateYanks.set(b, { killRing: [], killIdx: 0, registers: {} });
}
function yankState(b = E.current): EdYankState { return privateYanks.get(b) ?? E; }
/* The minibuffer, the echo area and the window tree are per frame (R9.2): E.minibuf, E.mini, E.echo,
   E.root, E.sel and the rest are accessors onto the selected frame (below, after Window). */

function getBuffer(name: string) {
  const owners = byLabel.get(name);
  if (!owners) return null;
  // Only legacy duplicate labels need the old MRU tie-break.
  return owners.size === 1 ? owners.values().next().value! : E.buffers.find(b => b.name === name) ?? null;
}
function getBufferCreate(name: string) {
  let b = getBuffer(name);
  if (!b) { b = new Buffer(name); registerBuffer(b); if (E.booted) runHookSafely('buffer-list-update-hook', []); }
  return b;
}

/* Delimiter content excludes the CR in CRLF; e is the end returned by eol. */
const physicalContentEnd = (r: EdPhysicalText, e: number) => e < r.length && r.charCodeAt(e - 1) === 13 ? e - 1 : e;

interface EcExcerptState {
  version: number;
  bounds: EdFenceBody;
  closeEnd: number;
  range: EdTextViewRange;
  visible: EdFenceBody | null;
}
const excerptStates = new WeakMap<EdBuffer, EcExcerptState>();
const sourceExcerpts = new WeakMap<EdBuffer, Set<EdBuffer>>();
// Private inline facades have the same lifetime and write gate as visible ones,
// but are not buffers one can switch to by name.
const inlineFacades = new WeakSet<EdBuffer>();
// Readers own a separate pin, independent of the inline command cache and of
// any visible excerpt. An unavailable notification ends the reader's lease.
const fenceReaders = new WeakMap<EdBuffer, (view: EdBuffer, available: boolean) => void>();
function languageMode(label: string) {
  const fn = L.get('fence-language-mode');
  if (typeof fn !== 'function') return null;
  const mode = L.apply(fn, [label]);
  return mode instanceof Sym ? mode : null;
}
// Window history and retired views can refer to a live buffer, but neither
// owns its lifetime. Detach all such references at once on an explicit kill.
const bufferHandles = new WeakMap<EdBuffer, { source: EdBuffer | null }>();
function bufferHandle(b: EdBuffer): EdBufferHandle {
  let handle = bufferHandles.get(b);
  if (!handle) bufferHandles.set(b, handle = { source: b });
  return handle;
}

/* Immutable row runs: an edit can keep whole stretches of the previous map,
   with one translation per run rather than rebasing each following row. */
interface EcRowRun {
  rows: EdTextViewLine[]; from: number; to: number; index: number;
  start: number; logical: number;
}
class EcExcerptMap implements EdTextViewMap {
  readonly runs: EcRowRun[] = [];
  length = 0;
  count = 0;
  private lastRun(p: number, key: 'logical' | 'start' | 'index') {
    let lo = 0, hi = this.runs.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1, run = this.runs[mid];
      if ((key === 'index' ? run.index : run.rows[run.from][key] + run[key]) <= p) lo = mid;
      else hi = mid;
    }
    return lo;
  }
  at(i: number) {
    const r = this.runs[this.lastRun(i, 'index')], l = r.rows[r.from + i - r.index];
    return r.start || r.logical
      ? { start: l.start + r.start, source: l.source + r.start, logical: l.logical + r.logical } : l;
  }
  lineAt(p: number, key: 'logical' | 'start' = 'logical') {
    const r = this.runs[this.lastRun(p, key)];
    let lo = r.from, hi = r.to;
    p -= r[key];
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (r.rows[mid][key] <= p) lo = mid; else hi = mid;
    }
    return r.index + lo - r.from;
  }
  append(rows: EdTextViewLine[], from = 0, to = rows.length, start = 0, logical = 0) {
    if (from >= to) return;
    const last = this.runs.at(-1);
    if (last && last.rows === rows && last.to === from && last.start === start && last.logical === logical) last.to = to;
    else this.runs.push({ rows, from, to, start, logical, index: this.count });
    this.count += to - from;
  }
  copyTo(target: EcExcerptMap, i: number, end: number, physical: number, logical: number) {
    for (let k = this.lastRun(i, 'index'); i < end; k++) {
      const r = this.runs[k], next = Math.min(end, r.index + r.to - r.from);
      target.append(r.rows, r.from + i - r.index, r.from + next - r.index, r.start + physical, r.logical + logical);
      i = next;
    }
  }
}
function excerptPrefixLimit(prefix: string) {
  // The matcher permits up to three additional spaces before each quote marker.
  let length = prefix.length;
  for (let i = prefix.indexOf('>'); i >= 0; i = prefix.indexOf('>', i + 1)) length += 3;
  return length;
}
function excerptRowPrefix(rope: EdPhysicalText, at: number, stop: number, end: number, { prefix, quotePadding }: EdFenceBody, limit: number) {
  const textEnd = stop < end ? physicalContentEnd(rope, stop) : end;
  return globalThis.EdBabelCore.fenceLinePrefix(rope.slice(at, Math.min(textEnd, at + limit)), prefix, 0, quotePadding);
}
/* Test one row without building a projection or creating an excerpt. The closer
   of an adjacent empty body represents logical zero only in the excerpt. */
function fenceBodyContainsPoint(source: EdBuffer, bounds: EdFenceBody, p: number) {
  if (p < bounds.start || p > bounds.end || p >= bounds.close) return false;
  if (!bounds.prefix) return true;
  const rope = source.rope, at = bol(rope, p);
  const width = excerptRowPrefix(rope, at, Math.min(eol(rope, at), bounds.end), bounds.end, bounds, excerptPrefixLimit(bounds.prefix));
  return width !== null && p >= at + width;
}
function excerptRange(rope: EdTextViewRange['rope'], start: number, end: number, bounds: EdFenceBody, adjacent: boolean,
    old?: EdTextViewRange, changes: readonly EdChangedSpan[] = []): EdTextViewRange | null {
  const { prefix } = bounds;
  if (!prefix) return { rope, start, end };
  const m = old?.projection as EcExcerptMap | undefined, map = new EcExcerptMap();
  const limit = excerptPrefixLimit(prefix);
  let rows: EdTextViewLine[] = [], i = 0, delta = 0, logical = 0;
  const finish = (length: number) => {
    map.append(rows);
    map.length = length;
    return { rope, start, end, projection: map };
  };
  for (let at = start;;) {
    while (i < changes.length && changes[i].end <= at) {
      const span = changes[i++];
      delta = span.end - span.oldEnd;
    }
    const dirty = changes[i], stopBefore = Math.min(dirty?.start ?? end, end);
    if (m && old && !adjacent && at <= stopBefore) {
      const pos = at - delta - old.start, first = m.lineAt(pos, 'start'), head = m.at(first);
      if (head.start === pos) {
        const physical = old.start + delta - start, shift = logical - head.logical;
        if (stopBefore === end && old.end + delta === end && (!dirty || dirty.start > end)) {
          map.append(rows);
          rows = [];
          m.copyTo(map, first, m.count, physical, shift);
          return finish(m.length + shift);
        }
        const tail = m.lineAt(stopBefore - delta - old.start, 'start');
        if (tail > first) {
          map.append(rows);
          rows = [];
          m.copyTo(map, first, tail, physical, shift);
          const next = m.at(tail);
          at = old.start + next.start + delta;
          logical = next.logical + shift;
          continue;
        }
      }
    }
    const stop = Math.min(eol(rope, at), end);
    const width = adjacent ? 0 : excerptRowPrefix(rope, at, stop, end, bounds, limit);
    if (width === null) return null;
    const source = at + width;
    rows.push({ start: at - start, source: source - start, logical });
    if (stop === end) return finish(logical + end - source);
    logical += stop + 1 - source;
    at = stop + 1;
  }
}
const excerptLength = (r: EdTextViewRange) => r.projection?.length ?? r.end - r.start;
function excerptPhysical(r: EdTextViewRange, p: number) {
  if (!r.projection) return r.start + p;
  const l = r.projection.at(r.projection.lineAt(p));
  return r.start + l.source + p - l.logical;
}
function excerptLogical(r: EdTextViewRange, p: number, clip = false) {
  if (p < r.start) return clip ? 0 : null;
  if (p > r.end) return clip ? excerptLength(r) : null;
  if (!r.projection) return p - r.start;
  p -= r.start;
  const m = r.projection, l = m.at(m.lineAt(p, 'start'));
  return p < l.source ? (clip ? l.logical : null) : l.logical + p - l.source;
}
function excerptRowLogical(r: EdTextViewRange, p: number) {
  const m = r.projection;
  if (!m) return null;
  p -= r.start;
  const l = m.at(m.lineAt(p, 'start'));
  return p === l.start ? l.logical : null;
}

/* Preserve the last requested string for readers such as LSP. Changes are
   lazy: rapid consecutive edits coalesce before anyone asks for the bytes. */
function carryExcerptText(old: EdTextViewRange, next: EdTextViewRange, rows: EdChangedSpan[]) {
  const cached = old.materialized;
  if (!cached) return;
  const spans: EdChangedSpan[] = [];
  let from = 0, to = 0;
  for (const row of rows) {
    const oldStart = excerptLogical(old, row.oldStart, true)!, oldEnd = excerptLogical(old, row.oldEnd, true)!;
    const start = excerptLogical(next, row.start, true)!, end = excerptLogical(next, row.end, true)!;
    if (start - to !== oldStart - from) return;
    if (end > start || oldEnd > oldStart) spans.push({ start, end, oldStart, oldEnd });
    from = oldEnd;
    to = end;
  }
  if (excerptLength(next) - to !== excerptLength(old) - from) return;
  for (const { start, end, oldStart, oldEnd } of spans)
    appendTextChange(cached.changes, start, oldEnd - oldStart, end - start);
  next.materialized = cached;
}

function accessibleFence(source: EdBuffer, bounds: EdFenceBody, closeEnd: number) {
  const q = source.restriction;
  return !q || bounds.open >= q.s && closeEnd <= q.e;
}
function activeExcerpt(b: EdBuffer) {
  const s = excerptStates.get(b);
  if (!s) return null;
  const source = b.excerpt!.source!;
  // An early source hook can read while the edit log is ahead of the excerpt update.
  return s.version === source.ver && s.range.rope === source.rope && accessibleFence(source, s.bounds, s.closeEnd) ? s : null;
}
function excerptBounds(b: EdBuffer) { return activeExcerpt(b)?.bounds ?? null; }
/* Published source offsets remain valid in an in-flight draft only when
   they still address the same represented unit (or the same endpoint). */
function mapExcerptDraftPoint(ops: EdAppliedOp[], p: number, reverse: boolean) {
  const step = reverse ? -1 : 1;
  for (let i = reverse ? ops.length - 1 : 0; i >= 0 && i < ops.length; i += step) {
    const [pos, del, ins] = ops[i];
    if (p < pos) continue;
    const gone = (reverse ? ins : del).length;
    if (p < pos + gone) return null;
    p += (reverse ? del : ins).length - gone;
  }
  return p;
}
function excerptPoint(b: EdBuffer, sourcePos: number) {
  const r = activeExcerpt(b)?.range;
  if (!r || !Number.isSafeInteger(sourcePos)) return null;
  const p = excerptLogical(r, sourcePos), draft = readableExcerptDraft(b);
  if (p === null || !draft) return p;
  const physical = mapExcerptDraftPoint(draft.ops, sourcePos, false);
  return physical === null ? null : excerptLogical(draft.body, physical);
}
function excerptSourcePoint(b: EdBuffer, logicalPos: number) {
  const live = activeExcerpt(b)?.range;
  if (!live || !Number.isSafeInteger(logicalPos)) return null;
  const draft = readableExcerptDraft(b), r = draft?.body ?? live;
  if (logicalPos < 0 || logicalPos > excerptLength(r)) return null;
  const p = excerptPhysical(r, logicalPos);
  if (!draft) return p;
  const physical = mapExcerptDraftPoint(draft.ops, p, true);
  return physical === null || excerptLogical(live, physical) === null ? null : physical;
}
function readableExcerptDraft(b: EdBuffer) {
  return !rendering && !timerActive && !excerptCallbackOutsideCommand && E.current === b
    ? excerptCommands.get(b)?.draft : undefined;
}

// A queued reading selection needs proof of incarnation as well as a text
// revision: a reload can replace a source with byte-identical contents.
const excerptTokens = new WeakMap<EdBuffer, { ver: number; token: number }>();
let nextExcerptToken = 0;
function excerptSourceToken(b: EdBuffer) {
  const saved = excerptTokens.get(b);
  if (saved?.ver === b.ver) return saved.token;
  const token = ++nextExcerptToken;
  excerptTokens.set(b, { ver: b.ver, token });
  return token;
}
function releaseRawExcerpts(source: EdBuffer) {
  checkedTransaction?.refuse('Cannot replace or release a source inside a checked change hook');
  excerptTokens.delete(source);
  hooks.documentBaselineChanged?.(source);
  globalThis.EdExcerptLists?.release(source);
}
function refuseListWrite(): never {
  return signal('user-error', 'Cannot replace an excerpt list: edit a single live occurrence or visit its source.');
}
function makeExcerptList(name: string, pieces: EdExcerptPiece[]): EdBuffer {
  return makeListBuffer(name, changed => globalThis.EdExcerptLists.create(pieces, changed));
}
function makeTanglePreview(note: EdBuffer, base: string, target: string): EdBuffer {
  if (!E.buffers.includes(note) || note.excerpt || note.excerptList || note.minibuf || rawLanguageBuffers.has(note) ||
      note.restriction || note.fileFormat?.binary)
    return signal('user-error', 'Tangle preview requires a live, ordinary, unnarrowed text source');
  return makeListBuffer(`*Tangle: ${target}*`, changed =>
    globalThis.EdExcerptLists.createTangle(note, base, target, changed, mapFenceToken));
}
function tangleOrigin(view: EdBuffer, p: number) {
  if (!E.buffers.includes(view) || clampPoint(view, p) !== p || readableListDraft(view) || !excerptGap(view.rope, p)) return null;
  return view.excerptList?.tangle?.origin(p) ?? null;
}
function makeListBuffer(name: string, build: (changed: (edits: readonly EdExcerptListEdit[]) => void) => EdExcerptList): EdBuffer {
  let unique = name;
  for (let i = 2; getBuffer(unique); i++) unique = `${name}<${i}>`;
  const b = new Buffer(unique, false);
  const list = build(edits => {
    const pending = listCommands.get(b);
    if (pending && !pending.committing) { pending.failed = true; discardListDraft(pending); }
    const projection = pending?.markerProjection;
    if (projection) {
      pending!.markerProjection = undefined;
      projectListMarkers(pending!, projection, edits);
    }
    for (const [pos, del, ins, id, retired] of edits) {
      // Replacing a dead occurrence by its label must not advance an
      // interior caret into the next (possibly adjacent) live occurrence.
      const keepPoint = retired ? (pt: number, w: EdWindow | null) => pos <= pt && (pt < pos + del ||
        pt === pos + del && !!w && listAffinity.get(w)?.id === id) :
        !id && list.tangle ? (pt: number, w: EdWindow | null) => {
          // A generated insertion on the right of a deliberately left-affine
          // gap must not drag the editing caret into the generated text.
          const a = pt === pos && w?.buffer === b && listAffinity.get(w);
          const o = a && a.gen === selectionGeneration && list.occurrence(a.id);
          return !!o && o.base + o.end - o.start === pos;
        } : null;
      const here = keepPoint?.(b.pt, selWin());
      const windows = keepPoint ? allWindows().filter(w => w.buffer === b && keepPoint(w.pt, w)) : null;
      shiftMarkers(b, pos, del, ins, undefined, undefined, false, projection?.bindings);
      moveRestriction(b, pos, del, ins);
      shiftExcerptStarts(b, pos, del, ins);
      if (here) b.pt = pos;
      if (windows) for (const w of windows) w.pt = pos;
    }
    b.ver++; // A layout generation, not a local edit, a save point or an OT revision.
    b._lv = -1;
    globalThis.EdCursors?.edited(b);
    scheduleRender();
  });
  b.excerptList = list;
  b.mode = 'excerpt-list-mode';
  Object.defineProperties(b, {
    rope: { get: () => readableListDraft(b)?.reader ?? list },
    modified: { get: () => list.modified, set() {} },
  });
  registerBuffer(b);
  if (E.booted) runHookSafely('buffer-list-update-hook', []);
  return b;
}

function makeFenceExcerpt(source: EdBuffer, pos: number, name: string): EdBuffer {
  const bounds = !source.excerpt && !source.excerptList && E.buffers.includes(source) ? hooks.fenceBody?.(source, pos) : null;
  if (!bounds) return signal('user-error', 'No closed code fence here');
  return createFenceFacade(source, bounds, name, false, languageMode(bounds.lang));
}
function createFenceFacade(source: EdBuffer, bounds: EdFenceBody, name: string, privateView: boolean, mode: ReturnType<typeof languageMode>,
    readerChanged?: (view: EdBuffer, available: boolean) => void): EdBuffer {
  const rope = source.rope, closeEnd = physicalContentEnd(rope, eol(rope, bounds.close));
  if (!accessibleFence(source, bounds, closeEnd)) signal('user-error', 'Code fence is outside the narrowed source');
  const range = excerptRange(rope, bounds.start, bounds.end, bounds, !bounds.terminator);
  if (!range) return signal('user-error', 'The code fence body cannot be projected');
  let unique = name;
  if (!privateView) for (let i = 2; getBuffer(unique); i++) unique = `${name}<${i}>`;
  const b = new Buffer(unique, false);
  const owner = b.excerpt = bufferHandle(source);
  const yanks = privateYanks.get(source);
  if (yanks) privateYanks.set(b, yanks);
  b.mode = 'fundamental-mode';
  Object.defineProperty(b, 'modified', { get: () => !!owner.source?.modified, set() {} });
  let localReadOnly = false;
  Object.defineProperty(b, 'readOnly', {
    get: () => localReadOnly || !excerptStates.has(b) || !owner.source || owner.source.readOnly ||
      !!owner.source.shared && !hooks.guardShared?.(owner.source),
    set: (value: boolean) => { localReadOnly = value; },
  });
  const reader = globalThis.Rope.view(() => {
    const active = activeExcerpt(b);
    if (!active) return null;
    return readableExcerptDraft(b)?.body ?? active.range;
  });
  Object.defineProperty(b, 'rope', {
    get: () => reader,
    set: () => denyExcerpt(b, 'Cannot replace the rope of a fence view'),
  });
  excerptStates.set(b, { version: source.ver, bounds, closeEnd, range, visible: bounds });
  let views = sourceExcerpts.get(source);
  if (!views) sourceExcerpts.set(source, views = new Set());
  if (mode) {
    const same = [...views].find(v => excerptBounds(v)?.open === bounds.open && v.mode === mode.name);
    if (same) { b.mode = same.mode; b.locals = same.locals ??= new Map(); }
    else {
      const saved = E.current; E.current = b;
      try { L.call('fence-language-setup', [mode]); } finally { E.current = saved; }
    }
  }
  views.add(b);
  if (readerChanged) { fenceReaders.set(b, readerChanged); b.readOnly = true; }
  else if (privateView) inlineFacades.add(b);
  else {
    registerBuffer(b);
    if (E.booted) runHookSafely('buffer-list-update-hook', []);
  }
  return b;
}
function observeFence(source: EdBuffer, bounds: EdFenceBody, changed: (view: EdBuffer, available: boolean) => void) {
  return createFenceFacade(source, bounds, ' *fence reader*', true, languageMode(bounds.lang), changed);
}
function retireExcerpt(b: EdBuffer) {
  const s = excerptStates.get(b);
  if (!s) return;
  const source = b.excerpt!.source!, views = sourceExcerpts.get(source)!;
  excerptStates.delete(b);
  views.delete(b);
  Ed.syntax?.retire(b);
  if (!views.size) sourceExcerpts.delete(source);
  if (s.visible) {
    globalThis.Ed.syncExcerpt(b, s.range, null, null);
    scheduleRender();
  }
  fenceReaders.get(b)?.(b, false);
  fenceReaders.delete(b);
  frameEvent('excerpt-retired', E.frame, b);
}
function releaseExcerpt(b: EdBuffer) {
  releaseRawExcerpts(b);
  if (b.excerpt) retireExcerpt(b);
  else for (const view of sourceExcerpts.get(b) ?? []) retireExcerpt(view);
}
function releaseBufferReferences(b: EdBuffer) {
  Ed.viewStreams?.retire(b);
  b._wix = null; // A refresh of its word index still waiting then reads nothing.
  forgetBufferJumps(b);
  b.excerptList?.dispose();
  releaseExcerpt(b);
  const handle = bufferHandles.get(b);
  if (handle) { handle.source = null; bufferHandles.delete(b); }
}
/* Replay each splice in its own coordinate space. Prefix edits can move an intact
   token, but even a transient splice through its interior destroys its identity. */
function mapFenceToken(start: number, width: number, ops: EdAppliedOp[]) {
  for (const [pos, del, ins] of ops) {
    if (pos >= start + width) continue;
    if (pos + del.length > start) return null;
    start += ins.length - del.length;
  }
  return start;
}
// The old body through its structural terminator is byte-identical at +delta
// iff every sequential splice lies outside it. Delimiters must still be parsed.
function unchangedBodyShift(b: EdFenceBody, ops: EdAppliedOp[]) {
  let delta = 0;
  for (const [pos, del, ins] of ops) {
    if (pos >= b.close + delta) continue;
    if (pos >= b.start + delta || pos + del.length > b.start + delta) return null;
    delta += ins.length - del.length;
  }
  return delta;
}
hooks.excerptChanged = (source, ops) => {
  globalThis.EdExcerptLists?.changed(source, ops);
  const views = sourceExcerpts.get(source);
  if (!views) return;
  const rope = source.rope;
  let changes: EdChangedSpan[] | undefined;
  for (const b of views) {
    const s = excerptStates.get(b)!;
    const { bounds: prev, visible: old, version, range: oldRange } = s;
    // Neither a snapshot nor an incomplete batch can prove delimiter identity.
    if (s.range.rope !== rope) { retireExcerpt(b); continue; }
    if (version !== source.ver) {
      if (!ops || version + ops.length !== source.ver) { retireExcerpt(b); continue; }
      const openWidth = prev.openTokenEnd - prev.openToken, closeWidth = prev.closeTokenEnd - prev.closeToken;
      const open = mapFenceToken(prev.openToken, openWidth, ops), close = mapFenceToken(prev.closeToken, closeWidth, ops);
      const delta = unchangedBodyShift(prev, ops);
      const bounds = open !== null && close !== null ? hooks.fenceBody?.(source, open) : null;
      if (!bounds || open === null || close === null || bounds.lang !== prev.lang ||
          bounds.openToken !== open || bounds.openTokenEnd !== open + openWidth ||
          bounds.closeToken !== close || bounds.closeTokenEnd !== close + closeWidth) {
        retireExcerpt(b); continue;
      }
      const samePrefix = bounds.prefix === prev.prefix && bounds.minIndent === prev.minIndent &&
        bounds.quotePadding?.length === prev.quotePadding?.length && !bounds.quotePadding?.some((q, i) => q !== prev.quotePadding![i]);
      const reusable = samePrefix && delta !== null && bounds.start === prev.start + delta &&
        bounds.end === prev.end + delta && bounds.close === prev.close + delta;
      const incremental = samePrefix && !!prev.terminator && !!bounds.terminator && !!oldRange.projection;
      const range = reusable
        ? { rope, start: bounds.start, end: bounds.end, projection: oldRange.projection, materialized: oldRange.materialized }
        : excerptRange(rope, bounds.start, bounds.end, bounds, !bounds.terminator, incremental ? oldRange : undefined,
          incremental ? changes ??= changedRows(rope, textChanges(ops)) : undefined);
      if (!range) { retireExcerpt(b); continue; }
      if (!reusable && incremental) carryExcerptText(oldRange, range, changes!);
      s.version = source.ver; s.bounds = bounds; s.closeEnd = physicalContentEnd(rope, eol(rope, bounds.close));
      s.range = range;
    }
    s.visible = accessibleFence(source, s.bounds, s.closeEnd) ? s.bounds : null;
    if (ops && version !== s.version && !(old && s.visible)) {
      // The projection is masked at one or both ends of this batch; its
      // restriction still belongs to the same source characters.
      const q = old ? b.restriction : hiddenExcerptRestriction.get(b);
      if (q) {
        q.s = projectExcerptPosition(oldRange, s.range, ops, q.s, 'before');
        q.e = projectExcerptPosition(oldRange, s.range, ops, q.e, 'after');
      }
    }
    if (old || s.visible) syncExcerpt(b, old ? oldRange : null, s.visible ? s.range : null,
      ops && version + ops.length === source.ver ? ops : null, prev.openToken);
    fenceReaders.get(b)?.(b, !!s.visible);
  }
};
/* signal does not return */
function toBuffer(x: SchemeValue): EdBuffer;
function toBuffer(x: SchemeValue) {
  if (x instanceof Buffer) return x;
  if (typeof x === 'string') { const b = getBuffer(x); if (!b) signal('error', 'No such buffer ' + x); return b!; }
  if (x === false || x === undefined) return E.current;
  signal('wrong-type-argument', intern('bufferp'), x);
}
/* ---------- windows: a tree of splits whose leaves show buffers ---------- */
interface Window extends EdWindow {}
class Window {
  declare static count: number | undefined;
  jumps: (EdJumpEntry | null)[] = [];
  jumpIdx = 0;
  private shown!: EdBuffer;
  private binding?: object;
  get displayBinding() { return this.binding ??= {}; }
  get buffer() { return this.shown; }
  set buffer(b: EdBuffer) { if (b !== this.shown) { this.binding = undefined; this.shown = b; } }
  constructor(buffer: EdBuffer) {
    this.id = Window.count = (Window.count || 0) + 1;
    this.buffer = buffer; this.pt = buffer ? buffer.pt : 0; this.start = 0; this.lastLine = 0; this.rows = 20; this.prev = []; this.popup = false;
    this.el = null; this.view = null; this.ml = null; this.parent = null; this.dedicated = false;
  }
  __print() { return '#<window ' + this.id + ' on ' + (this.buffer ? this.buffer.name : 'nothing') + '>'; }
  get __type() { return 'window'; }
}
interface Split extends EdSplit {}
class Split { constructor(dir: 'h' | 'v', children: EdWindowNode[]) { this.dir = dir; this.children = children; this.parent = null; this.el = null; for (const c of children) c.parent = this; } }
/* The per-frame state (R9.2): tabs own the window trees, selections and winner history; a frame owns the
   minibuffer with its echo area, prompt and flash, and whether it has the keyboard. A Frame adds the page
   parts. With no frame (headless: edwind, the tests, a served runtime before its first card) the
   implicit state E.implicit holds one window tree, so the core works unchanged. */
let selectionGeneration = 0;
function invalidateInputTarget() {
  selectionGeneration++;
  frameEvent('input-target-invalidated', E.frame);
  wakeUp();
}
interface FrameState extends EdFrameState {}
class FrameState {
  constructor() {
    this.tabs = [{ wroot: null, sel: null, winHistory: [], winFuture: [], buffers: [] }];
    this.tabIndex = 0; this.closedTabs = [];
    this.minibuf = new Buffer(' *Minibuf-1*'); this.minibuf.mode = 'minibuffer-mode'; this.minibuf.minibuf = true;
    this.mini = null; this.miniFlash = ''; this.echo = ''; this.prompt = null; this.focused = false;
    this.restoreScroll = false; this.recenter = null;
  }
  get tab() { return this.tabs[this.tabIndex]; }
  get wroot() { return this.tab.wroot; }
  set wroot(v) { this.tab.wroot = v; }
  get sel() { return this.tab.sel; }
  set sel(v) { this.tab.sel = v; }
  get winHistory() { return this.tab.winHistory; }
  set winHistory(v) { this.tab.winHistory = v; }
  get winFuture() { return this.tab.winFuture; }
  set winFuture(v) { this.tab.winFuture = v; }
}
E.implicit = new FrameState();
/* The frame the core is working on: the one being drawn (render swaps it in), else the selected one,
   else the implicit state. E.root, E.sel, E.mini, E.minibuf, E.echo and the rest read and write it. */
let rendering: EdFrameState | null = null;
const FS = () => rendering || E.frame || E.implicit;
for (const [k, f] of [['root', 'wroot'], ['sel', 'sel'], ['winHistory', 'winHistory'], ['winFuture', 'winFuture'], ['mini', 'mini'], ['minibuf', 'minibuf'],
  ['miniFlash', 'miniFlash'], ['echo', 'echo'], ['prompt', 'prompt'], ['focused', 'focused'], ['restoreScroll', 'restoreScroll'], ['recenter', 'recenter']] as [string, keyof EdFrameState][])
  Object.defineProperty(E, k, { get() { return FS()[f]; }, set(v) { (FS() as Record<keyof EdFrameState, unknown>)[f] = v; }, enumerable: true, configurable: true });
Object.defineProperty(E, 'win', { get() { return E.sel ? E.sel.buffer : null; }, set(b) {
  const w = E.sel;
  if (w) { w.buffer = b; notifySelectedBufferChange(w); }
} });
function leaves(node: EdWindowNode | null, out?: EdWindow[]): EdWindow[] { out = out || []; if (!node) return out; if (node instanceof Window) out.push(node); else for (const c of (node as EdSplit).children) leaves(c, out); return out; }
function windowList() { return leaves(E.root); }
/* Whether quitting W leaves another window to go on in. A window ASIDE only shows something for the others, unless a
   text that can be edited was put in it. */
function quitLeavesWindow(w: EdWindow) {
  const aside = (x: EdWindow) => x.aside && x.buffer.readOnly && !x.buffer.file;
  return windowList().some(x => x !== w && (aside(w) || !aside(x)));
}
/* Live and reopenable windows must follow buffer edits and kills, even when not on screen. */
function allWindows() {
  const out: EdWindow[] = [];
  for (const f of [E.implicit, ...E.frames]) {
    for (const tab of f.tabs) leaves(tab.wroot, out);
    for (const { tab } of f.closedTabs) leaves(tab.wroot, out);
  }
  return out;
}
/* The preview is a renderer-only leaf. Selection, commands and winner history use the real tree. */
const previewTrees = new WeakMap<EdWindow, { side: EdSplit; copies: WeakMap<EdSplit, EdSplit> }>();
function previewTarget(node: EdWindowNode, selected: EdWindow | null): EdWindow | null {
  if (!('children' in node)) return node !== selected && !node.dedicated ? node : null;
  for (const child of node.children) {
    const target = previewTarget(child, selected);
    if (target) return target;
  }
  return null;
}
function displayRoot(f = FS()): EdWindowNode | null {
  const root = f.wroot, preview = f.preview;
  if (!root || !preview) return root;
  let tree = previewTrees.get(preview);
  if (!tree) previewTrees.set(preview, tree = { side: new Split('h', []), copies: new WeakMap() });
  const other = previewTarget(root, f.sel);
  if (!other) {
    tree.side.children[0] = root; tree.side.children[1] = preview;
    return tree.side;
  }
  let node: EdWindowNode = other, view: EdWindowNode = preview;
  while (node.parent) {
    const p: EdSplit = node.parent;
    let copy = tree.copies.get(p);
    if (!copy) tree.copies.set(p, copy = new Split(p.dir, []));
    copy.children.length = p.children.length; copy.sizes = p.sizes;
    for (let i = 0; i < p.children.length; i++) copy.children[i] = p.children[i] === node ? view : p.children[i];
    view = copy; node = p;
  }
  return view;
}
function setWindowPreview(w: EdWindow | null) {
  const f = FS();
  if (w) w.previewOnly = true;
  f.preview = w;
  if (f instanceof Frame) f._rkey = null;
  scheduleRender();
}

/* The selected window of the selected frame, whatever frame is being drawn. */
const selWin = () => (E.frame || E.implicit).sel;
/* Every minibuffer (one per frame, plus the implicit one). */
function allMinibufs() { return [E.implicit.minibuf, ...E.frames.map(f => f.minibuf)]; }
/* Run FN with frame F as the one the accessors read (redisplay of a frame that is not selected). */
function withFrame<T>(f: EdFrameState | null, fn: () => T): T { const save = rendering; rendering = f; try { return fn(); } finally { rendering = save; } }
/* A stream command may resume while another frame has the keyboard. Swap only
   the synchronous editor context: no focus, input generation, tab or blur event. */
function withCommandFrame<T>(owner: EdFrameState, run: () => T): T {
  const selected = E.frame, from = selected ?? E.implicit;
  if (owner !== E.implicit && !frameLive(owner)) throw new SchemeError('stale-view-stream', 'View frame is no longer live', []);
  if (owner === from) return run();
  const buffer = E.current, w = from.sel;
  if (w) w.pt = w.buffer.pt;
  E.frame = owner === E.implicit ? null : owner as EdFrame;
  if (owner.sel) owner.sel.buffer.pt = Math.min(owner.sel.pt, owner.sel.buffer.rope.length);
  E.current = owner.mini ? owner.minibuf : owner.sel!.buffer;
  try { return run(); }
  finally {
    if (owner.sel) owner.sel.pt = owner.sel.buffer.pt;
    E.frame = selected;
    if (w) w.buffer.pt = Math.min(w.pt, w.buffer.rope.length);
    E.current = buffer;
  }
}
function requireWindow(w: EdWindow) {
  let n: EdWindowNode = w;
  while (n.parent && n.parent.children.includes(n)) n = n.parent;
  if (n !== E.root) signal('user-error', 'Window is not in the active tab');
}
function selectWindow(w: EdWindow | null | undefined, keepPoint?: boolean) {
  if (!w || w.previewOnly) return;
  requireWindow(w);
  if (w === E.sel) { E.current = E.mini ? E.minibuf : w.buffer; return; }
  invalidateInputTarget();
  if (E.sel && E.sel.buffer) { E.sel.pt = E.sel.buffer.pt; globalThis.EdCursors?.park(E.sel); }
  E.sel = w;
  Ed.layouts?.changed();
  if (!keepPoint && w.buffer) w.buffer.pt = Math.min(w.pt, w.buffer.rope.length);
  globalThis.EdCursors?.activate(w);
  E.current = E.mini ? E.minibuf : w.buffer; E.restoreScroll = true;
  notifySelectedBufferChange();
}
function requireDisplayBuffer(b: EdBuffer) {
  if (inlineFacades.has(b) || fenceReaders.has(b)) signal('user-error', 'Use markdown-edit-code-body to display a fence');
  if (!bufferLive(b)) signal('user-error', `Buffer ${b.name} is not live`);
}
function setWindowBuffer(b: EdBuffer, w?: EdWindow | null) {
  requireDisplayBuffer(b);
  w = w || E.sel!;
  // Killing the dedicated buffer itself must still move its view to a live buffer.
  if (w.dedicated && w.buffer !== b && bufferLive(w.buffer)) signal('dedicated-window', 'Cannot rebind a dedicated window');
  if (w.buffer && w.buffer !== b) {
    if (w === selWin()) invalidateInputTarget();
    globalThis.EdCursors?.discard(w);
    searchPaint.delete(w); searchPreviewPaint.delete(w);
    w.prev = [w.buffer, ...w.prev.filter(x => x !== w.buffer)].slice(0, 20);
    w.buffer.lastStart = w.start; w.start = b.lastStart || 0;
    w._wrapStart = undefined;
    globalThis.EdSideDiff?.windowRebound(w);
  }
  const i = E.buffers.indexOf(b);
  if (i > 0) { bufferOrder.splice(i, 1); bufferOrder.unshift(b); }
  w.buffer = b; w.pt = b.pt;
  if (w === E.sel) {
    globalThis.EdCursors?.activate(w);
    E.current = E.mini ? E.minibuf : b; E.restoreScroll = true;
    const history = FS().tab.buffers;
    if (history[0] !== b) {
      const j = history.indexOf(b);
      if (j >= 0) history.splice(j, 1);
      history.unshift(b);
      if (history.length > 20) history.pop();
    }
  }
  notifySelectedBufferChange(w);
  hooks.prepareBuffer?.(b);
}
/* Order B as the buffer shown longest ago. */
function buryBuffer(b: EdBuffer) {
  const history = FS().tab.buffers, i = bufferOrder.indexOf(b);
  if (history.includes(b)) history.splice(history.indexOf(b), 1);
  if (i >= 0) bufferOrder.push(...bufferOrder.splice(i, 1));
}
function otherBuffer() {
  const ws = windowList(), b = E.win, history = FS().tab.buffers;
  const eligible = (x: EdBuffer) => x !== b && !x.name.startsWith(' ');
  const hidden = (x: EdBuffer) => eligible(x) && !ws.some(w => w.buffer === x);
  return history.find(hidden) || E.buffers.find(hidden) || history.find(eligible) || E.buffers.find(eligible) || b!;
}
function replaceNode(oldNode: EdWindowNode, newNode: EdWindowNode) {
  const p = oldNode.parent;
  newNode.parent = p;
  if (!p) E.root = newNode; else p.children[p.children.indexOf(oldNode)] = newNode;
}
function splitWindow(w: EdWindow | null, dir: string, size?: number) {
  // dir: 'below' or 'right'. The new window shows the same buffer and goes after W.
  w = w || E.sel!;
  requireWindow(w);
  requireDisplayBuffer(w.buffer);
  saveWinConfig();
  const nw = new Window(w.buffer); nw.pt = w.buffer.pt; nw.start = w.start;
  const axis = dir === 'right' ? 'h' : 'v';
  const p = w.parent;
  if (p && p.dir === axis) { p.children.splice(p.children.indexOf(w) + 1, 0, nw); nw.parent = p; p.sizes = undefined; }
  else { const parent = w.parent; const sp = new Split(axis, [w, nw]); sp.parent = parent; if (!parent) E.root = sp; else parent.children[parent.children.indexOf(w)] = sp; }
  Ed.layouts?.changed();
  return nw;
}
const aboveBottom = new WeakMap<EdWindow, [EdWindow, EdBuffer, number][]>();
/* Show B in a window across the bottom of the frame until closeBottomWindow. The other windows keep their shares of what
   is left. None of this is a step for winner-undo. */
function openBottomWindow(b: EdBuffer) {
  const w = new Window(b);
  aboveBottom.set(w, windowList().map(x => [x, x.buffer, viewStart(x)]));
  E.root = new Split('v', [E.root!, w]);
  rearranged();
  if (E.frame?.root) ensureWindowDom();
  return w;
}
/* Close W and its buffer. The other windows show the text again that they showed before. */
function closeBottomWindow(w: EdWindow) {
  if (windowList().includes(w)) deleteWindow(w, false);
  for (const [x, b, start] of aboveBottom.get(w)!) if (x.buffer === b) restoreViewStart(x, clampPoint(b, start));
  Ed.retireOwnedBuffer(w.buffer, () => true);
  rearranged();
}
// Leave tombstones until traversal: a killed current slot still has an older
// and a newer neighbour, even though its marker must stop retaining the buffer.
function forgetBufferJumps(b: EdBuffer) {
  for (const w of allWindows()) for (let i = 0; i < w.jumps.length; i++) {
    const entry = w.jumps[i];
    if (entry && (entry.display === b || entry.marker.buffer === b || entry.fence === b)) {
      entry.marker.release(); w.jumps[i] = null;
    }
  }
}
function discardWindowState(w: EdWindow) {
  globalThis.EdCursors?.discard(w);
  for (const entry of w.jumps) entry?.marker.release();
  w.jumps = []; w.jumpIdx = 0;
}
function detachWindow(w: EdWindow) {
  const p = w.parent!;
  p.children.splice(p.children.indexOf(w), 1); p.sizes = undefined;
  if (p.children.length === 1) replaceNode(p, p.children[0]);
}
/* The checks and the winner entry of a command that moves W in the tree. */
function rearrange(w: EdWindow) {
  requireWindow(w);
  if (E.root === w) signal('user-error', 'No other window');
  if (Ed.tabs.isTransient(FS().tab)) signal('user-error', 'Cannot rearrange linked panes');
  saveWinConfig();
}
function rearranged() { E.restoreScroll = true; Ed.layouts?.changed(); scheduleRender(); }
function exchangeWindows(a: EdWindow, b: EdWindow) {
  requireWindow(b); rearrange(a);
  const p = a.parent!, q = b.parent!, i = p.children.indexOf(a), j = q.children.indexOf(b);
  p.children[i] = b; q.children[j] = a;
  a.parent = q; b.parent = p;
  rearranged();
}
/* Give W the whole of one edge of the frame. */
function moveWindowToEdge(w: EdWindow, dir: 'h' | 'v', first: boolean) {
  rearrange(w);
  detachWindow(w);
  const root = E.root!;
  if (root instanceof Split && root.dir === dir) {
    root.children.splice(first ? 0 : root.children.length, 0, w); root.sizes = undefined;
    w.parent = root;
  } else E.root = new Split(dir, first ? [w, root] : [root, w]);
  rearranged();
}
function deleteWindow(w: EdWindow | null, checkpoint = true) {
  w = w || E.sel!;
  requireWindow(w);
  if (windowList().length === 1) signal('user-error', 'Attempt to delete the sole window');
  if (checkpoint) saveWinConfig();
  discardWindowState(w);
  const beside = w.parent!.children, i = beside.indexOf(w), next = leaves(beside[i + 1] ?? beside[i - 1])[0];
  detachWindow(w);
  if (w.el?.parentNode) { watchWindowDom(w.el, false); w.el.parentNode.removeChild(w.el); }
  if (E.sel === w) { E.sel = null; selectWindow(next); }
  Ed.layouts?.changed();
  return true;
}
function deleteOtherWindows(w: EdWindow | null) {
  w = w || E.sel!;
  requireWindow(w);
  if (windowList().length === 1) return;
  saveWinConfig();
  for (const x of windowList()) if (x !== w) {
    discardWindowState(x);
    if (x.el?.parentNode) { watchWindowDom(x.el, false); x.el.parentNode.removeChild(x.el); }
  }
  w.parent = null; E.root = w; selectWindow(w);
  Ed.layouts?.changed();
}
function viewStart(w: EdWindow) {
  const wrap = w._wrapStart;
  // Redisplay stores a physical line start, which can precede a mid-line narrowing.
  // A saved viewport describes the first accessible gap, not that renderer coordinate.
  return clampPoint(w.buffer, wrap?.version === w.buffer.ver && wrap.line === w.start ? wrap.gap : w.start);
}
function restoreViewStart(w: EdWindow, gap: number) {
  const b = w.buffer, wrap = w._wrapStart;
  if (wrap?.gap === gap && wrap.line === w.start && wrap.version === b.ver) return;
  const line = gap > 0 ? b.rope.lineStart(b.rope.lineOf(gap)) : 0;
  // Keep the renderer coordinate and the first visible wrapped gap in sync, even before paint.
  w.start = line;
  w._wrapStart = line < gap ? { line, gap, version: b.ver } : undefined;
}
function winConfig(f: EdFrameState) {
  const snap = (n: EdWindowNode): EdWinConfig => n instanceof Window ? {
    windowId: n.id, name: n.buffer.name, ref: bufferLive(n.buffer) ? bufferHandle(n.buffer) : { source: null },
    pt: n === f.sel ? n.buffer.pt : n.pt, start: viewStart(n), sel: n === f.sel, popup: n.popup,
  } : { dir: (n as EdSplit).dir, children: (n as EdSplit).children.map(snap), sizes: (n as EdSplit).sizes };
  return snap(f.wroot!);
}
function saveWinConfig() {
  const f = FS(); f.winHistory.push(winConfig(f)); if (f.winHistory.length > 50) f.winHistory.shift(); f.winFuture = [];
}
function windowFor(b: EdBuffer) { return windowList().find(w => w.buffer === b) || null; }
/* Show B in a window other than the selected one: reuse one, or split. */
function popToBuffer(b: EdBuffer, select?: boolean) {
  requireDisplayBuffer(b); // Before splitting, including for a private excerpt facade.
  const existing = windowFor(b);
  let w: EdWindow;
  if (existing) w = existing;
  else {
    const others = windowList().filter(x => x !== E.sel && !x.dedicated);
    if (others.length) w = others.find(x => x.popup) || others[others.length - 1];
    else { const sel = E.sel; w = splitWindow(sel, 'below'); w.popup = true; }
    setWindowBuffer(b, w);
  }
  if (select) selectWindow(w);
  return w;
}

/* ---------- frames: the page areas Edwin draws into ----------
   A frame is one view of the editor on a page (R9.2): a root element holding the window tree, the echo
   area and the input, with the menubar, the completion popup and the snipe boxes. The core never looks
   up page elements itself: it asks the selected frame for a part by name (frame.el), so a page can hold
   several frames. With no frame (headless) nothing is drawn. */
interface Frame extends EdFrame {}
class Frame extends FrameState {
  declare static count: number | undefined;
  constructor(root: HTMLElement | null, parts: Record<string, HTMLElement>) {
    super();
    this.id = Frame.count = (Frame.count || 0) + 1;
    this.root = root; this.parts = Object.assign(Object.create(null), parts);
    this.kind = 'console'; this.fontSize = null; this.legacy = true; this.listeners = [];
  }
  /* The part NAME (frame, menubar, windows, echo, input, corfu, snipe, presence): given at creation, or the
     element with that id inside the root, or the root itself. Parts made later (the popups) are found once made.
     A model frame (no root, DT0) has no parts: null. */
  el(name: string) {
    const p = this.parts[name];
    if (p) return p;
    const r = this.root; if (!r) return null;
    const el = r.id === name ? r : r.querySelector<HTMLElement>('#' + name);
    if (el) this.parts[name] = el;
    return el;
  }
  /* The buffer of the frame's selected window. */
  get buffer() { return this.sel ? this.sel.buffer : null; }
  focus() { const ta = this.el('input'); if (ta && ta.focus) ta.focus({ preventScroll: true }); else { selectFrame(this); this.focused = true; } }
  blur() { const ta = this.el('input'); if (ta && ta.blur && ta.ownerDocument.activeElement === ta) ta.blur(); else { this.focused = false; frameEvent('blur', this); } }
  /* Show B in the frame's selected window. */
  showBuffer<T extends EdBuffer | string>(b: T): T { withFrame(this, () => setWindowBuffer(toBuffer(b)!, this.sel)); if (E.frame === this) E.current = this.mini ? this.minibuf : this.sel!.buffer; scheduleRender(); return b; }
  point(): number { return E.frame === this ? this.sel!.buffer.pt : this.sel!.pt; }
  setPoint(p: number) {
    const w = this.sel!, b = w.buffer;
    if (b.excerptList && E.frame === this) invalidateInputTarget();
    p = Math.max(0, Math.min(b.rope.length, p));
    if (E.frame === this) b.pt = p;
    w.pt = p; globalThis.EdCursors?.pointMoved(w, p);
    scheduleRender(); return p;
  }
  /* Pixels from the top of the frame's element to the top of the drawn line holding POS, or null (R9.12). */
  lineTop(pos: number) {
    const w = this.sel; if (!w || !w.view) return null;
    const ls = bol(w.buffer.rope, Math.max(0, Math.min(w.buffer.rope.length, pos)));
    const ln = w.view.querySelector(`.ln[data-o="${ls}"]`); if (!ln) return null;
    const sc = frameScale(this), rr = this.root!.getBoundingClientRect(), lr = ln.getBoundingClientRect();
    return (lr.top - rr.top) / sc;
  }
  /* The buffer position under the client point, in this frame (works under a CSS transform, R9.9). */
  posFromPoint(x: number, y: number) { return withFrame(this, () => { const w = windowAt(x, y); return w ? posFromPoint(x, y, w) : null; }); }
  /* True while the frame's buffer has edits the server has not acknowledged (R9.15). */
  unacked() { const b = this.buffer; return !!(b && (b.inflight || (b.queue && b.queue.length))); }
  setFontSize(px: number) { this.fontSize = px; if (this.root) this.root.style.setProperty('--text-size', px + 'px'); E.metricsGen++; scheduleRender(); }
  destroy() { deleteFrame(this); }
  __print() { return '#<frame ' + this.id + '>'; }
  get __type() { return 'frame'; }
}
const liveFrames = new WeakSet<EdFrame>();
function frameLive(x: SchemeValue): x is EdFrame { return x instanceof Frame && liveFrames.has(x); }
/* Ed.makeFrame(el, {buffer, kind: 'card' | 'console', fontSize}) builds a frame's parts inside EL: the
   windows, the echo area, the hidden input textarea and the presence layer, with a menubar for a console
   (R9.2, R9.3). The older form makeFrame(root, parts) takes a page that already holds the parts
   (index.html); when created before boot, it gets its first window from boot. Otherwise a frame starts
   with one window on BUFFER (else the current buffer).
   Ed.makeFrame(null, {backend, buffer, kind, theme}) makes a model frame (DT0): no page, no DOM; each redisplay
   lays the frame out on backend.size()'s cell grid and hands the result to backend.draw (display.ts). */
function makeFrame(root: HTMLElement | null, opts?: EdMakeFrameOpts) {
  opts = opts || {};
  const b = opts.buffer ? toBuffer(opts.buffer) : bufferLive(E.current) ? E.current : E.sel?.buffer ?? E.buffers[0];
  if (b) requireDisplayBuffer(b);
  if (!root) return makeModelFrame(opts, b);
  const built = 'kind' in opts || 'buffer' in opts || 'fontSize' in opts;
  const f = new Frame(root, built ? {} : opts as Record<string, HTMLElement>);
  if (built) buildFrame(f, root, opts);
  if (b) f.wroot = f.sel = new Window(b);
  else if (built || E.booted) signal('error', 'Ed.makeFrame: no buffer for the initial window');
  E.frames.push(f);
  liveFrames.add(f);
  E.headless = false;
  if (!E.frame) selectFrame(f);
  if (built && hooks.wireFrame) hooks.wireFrame(f);
  if (built) { watchTheme(root); scheduleRender(); }
  return f;
}
function makeModelFrame(opts: EdMakeFrameOpts, b: EdBuffer) {
  const be = opts.backend;
  if (!be || typeof be.size !== 'function' || typeof be.draw !== 'function') signal('error', 'Ed.makeFrame: a frame needs an element, or a backend with size() and draw()');
  if (!b) signal('error', 'Ed.makeFrame: no buffer for the initial window');
  const f = new Frame(null, {});
  f.backend = be; f.legacy = false; f.kind = opts.kind === 'card' ? 'card' : 'console'; f.theme = opts.theme || null;
  f.wroot = f.sel = new Window(b); f.sel.pt = b.pt;
  E.frames.push(f);
  liveFrames.add(f);
  E.headless = false;
  if (!E.frame) selectFrame(f);
  scheduleRender();
  return f;
}
function buildFrame(f: Frame, root: HTMLElement, opts: EdMakeFrameOpts) {
  const doc = root.ownerDocument;
  host.page.addStyle('edwin-frame-style', FRAME_CSS);
  root.classList.add('edwin-frame', 'unfocused');
  f.kind = opts.kind === 'card' ? 'card' : 'console'; f.legacy = false;
  root.dataset.kind = f.kind;
  const mk = (tag: string, cls: string) => { const el = doc.createElement(tag); el.className = cls; root.appendChild(el); return el; };
  if (f.kind === 'console') {
    const nav = mk('nav', 'ed-menubar'); nav.setAttribute('aria-label', 'Commands');
    nav.innerHTML = '<span class="name">Edwin</span><button type="button" data-key="ESC">Esc</button><button type="button" data-cmd="evil-ex">Ex <kbd>:</kbd></button>' +
      '<button type="button" data-cmd="list-buffers">Buffers <kbd>:ls</kbd></button><button type="button" data-cmd="save-buffer">Save <kbd>:w</kbd></button>' +
      '<button type="button" data-cmd="evil-undo">Undo <kbd>u</kbd></button><button type="button" data-cmd="evil-help">Keys <kbd>:h</kbd></button>' +
      '<button type="button" data-cmd="evil-toggle-emacs-state">Vim ⇄ Emacs <kbd>C-z</kbd></button>' +
      (host.asyncFiles ? `<button type="button" data-cmd="find-file">Find file</button><button type="button" data-cmd="dired-jump">Files</button>
        ${host.asyncFiles.supportsPicker('file') ? '<button type="button" data-cmd="open-device-file">Open device file</button>' : ''}
        ${host.asyncFiles.supportsPicker('directory') ? '<button type="button" data-cmd="open-device-folder">Open device folder</button>' : ''}
        <button type="button" data-cmd="import-device-file">Import file</button>
        <button type="button" data-cmd="download-buffer">Download</button><button type="button" data-cmd="execute-extended-command">M-x</button>` : '') +
      '<span class="spacer"></span>';
    f.parts.menubar = nav;
  }
  f.parts.windows = mk('div', 'ed-windows');
  const echo = mk('div', 'ed-echo'); echo.setAttribute('aria-live', 'polite'); f.parts.echo = echo;
  const pres = mk('div', 'ed-presence'); f.parts.presence = pres;
  const ta = mk('textarea', 'ed-input');
  for (const [k, v] of [['autocapitalize', 'off'], ['autocomplete', 'off'], ['autocorrect', 'off'], ['spellcheck', 'false'], ['aria-label', 'Keyboard input']]) ta.setAttribute(k, v);
  f.parts.input = ta;
  f.parts.frame = root;
  if (opts.fontSize) { f.fontSize = opts.fontSize; root.style.setProperty('--text-size', opts.fontSize + 'px'); }
}
/* A change of data-theme on <html> redraws every frame (R9.10); the colours themselves are CSS variables. */
let themeWatch: MutationObserver | undefined;
function watchTheme(root: HTMLElement) {
  if (themeWatch) return;
  const doc = root.ownerDocument, win = doc.defaultView;
  if (!win || typeof win.MutationObserver !== 'function') return;
  themeWatch = new win.MutationObserver(() => { E.metricsGen++; frameRender(); });
  themeWatch.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}
/* The CSS scale an ancestor's transform applies to frame F (1 without one): layout pixels are divided by it
   to place overlays, and measured rectangles are divided by it to get layout pixels (R9.9). */
function frameScale(f: EdFrame) { const r = f.root; if (!r || !r.offsetWidth) return 1; const w = r.getBoundingClientRect().width; return w > 0 ? w / r.offsetWidth : 1; }
function selectFrame(f: EdFrame) {
  if (!frameLive(f)) signal('wrong-type-argument', 'not a live frame', f);
  if (E.frame === f) return f;
  parkFrameInput(E.frame);
  invalidateInputTarget();
  const old = E.frame || E.implicit;
  if (old.sel && old.sel.buffer) { old.sel.pt = old.sel.buffer.pt; globalThis.EdCursors?.park(old.sel); }
  E.frame = f;
  Ed.tabs?.frameSelected(old, f);
  if (f.sel && f.sel.buffer) { const b = f.sel.buffer; b.pt = Math.min(f.sel.pt, b.rope.length); E.current = f.mini ? f.minibuf : b; }
  globalThis.EdCursors?.activate(f.sel);
  resumeFrameInput(f);
  return f;
}
function deleteFrame(f: EdFrame) {
  const i = E.frames.indexOf(f); if (i < 0) return false;
  E.frames.splice(i, 1);
  liveFrames.delete(f);
  dropSelectedBufferObservers(f);
  for (const tab of f.tabs) for (const w of leaves(tab.wroot)) discardWindowState(w);
  for (const { tab } of f.closedTabs) for (const w of leaves(tab.wroot)) discardWindowState(w);
  const windows = f.el('windows');
  if (windows) watchWindowDom(windows, false);
  if (f.mini) { f.mini.action = undefined; f.mini.done = { quit: true }; wakeUp(); }
  if (keyTurnNow?.frame === f) endKeyTurn();
  for (const [el, type, fn, o] of f.listeners) el.removeEventListener(type, fn, o);
  f.listeners = [];
  if (!f.legacy && f.root) { for (const p of Object.values(f.parts)) if (p !== f.root && p.parentNode) p.parentNode.removeChild(p); f.root.classList.remove('edwin-frame', 'unfocused'); delete f.root.dataset.kind; }
  if (E.frame === f) {
    invalidateInputTarget();
    E.frame = null;
    const next = E.frames[0] || null;
    if (next) selectFrame(next);
    else {
      const s = E.implicit.sel;
      if (s && s.buffer) E.current = E.implicit.mini ? E.implicit.minibuf : s.buffer;
      globalThis.EdCursors?.activate(s);
      resumeFrameInput(null);
    }
  }
  if (!E.frames.length) E.headless = true;
  if (themeWatch && !E.frames.some(frame => frame.root && !frame.legacy)) {
    themeWatch.disconnect();
    themeWatch = undefined;
  }
  Ed.tabs?.collectGenerated();
  frameEvent('blur', f);
  return true;
}
/* Editor lifecycle events for frame observers, including changes to the current input target. */
const frameListeners: ((ev: EdFrameEvent) => void)[] = [];
function onFrameEvent(fn: (ev: EdFrameEvent) => void) { frameListeners.push(fn); return () => { const i = frameListeners.indexOf(fn); if (i >= 0) frameListeners.splice(i, 1); }; }
function frameEvent(type: string, frame: EdFrame | null, buffer?: EdBuffer | null) {
  if (type === 'blur' && frame === E.frame) invalidateInputTarget();
  if (type === 'point' && frame === E.frame && frame?.sel)
    globalThis.EdCursors?.pointMoved(frame.sel, frame.sel.buffer.pt);
  if (!frameListeners.length) return;
  const ev = { type, frame, buffer: buffer || (frame && frame.sel ? frame.sel.buffer : null) };
  for (const fn of frameListeners.slice()) { try { fn(ev); } catch (e) { console.error(e); } }
}

/* Index only subscribed frames and their selected windows. A window may be rebound
   outside its frame's command context (for example, when a buffer is killed). */
interface SelectedBufferObservers {
  frame: EdFrame | null;
  window: EdWindow | null;
  buffer: EdBuffer | null;
  revision: number;
  listeners: Map<object, { added: number; changed: () => void }>;
}
let selectedBufferObservers: Map<EdFrameState | EdWindow, SelectedBufferObservers> | undefined;
function onSelectedBufferChange(frame: EdFrame, changed: () => void) {
  if (!frameLive(frame)) signal('wrong-type-argument', 'not a live frame', frame);
  const observers = selectedBufferObservers ??= new Map();
  let state = observers.get(frame);
  if (!state) {
    const window = frame.sel;
    state = { frame, window, buffer: frame.buffer, revision: 0, listeners: new Map() };
    observers.set(frame, state);
    if (window) observers.set(window, state);
  }
  const { listeners } = state, id = {};
  listeners.set(id, { added: state.revision, changed });
  return () => { if (listeners.delete(id) && !listeners.size) dropSelectedBufferObservers(state.frame!); };
}
function dropSelectedBufferObservers(frame: EdFrame) {
  const observers = selectedBufferObservers;
  if (!observers) return;
  const state = observers.get(frame);
  if (!state) return;
  observers.delete(frame);
  if (state.window) observers.delete(state.window);
  if (!observers.size) selectedBufferObservers = undefined;
  // An old unsubscribe function may outlive this registration.
  state.frame = state.window = state.buffer = null;
  state.listeners.clear();
}
function notifySelectedBufferChange(target?: EdFrameState | EdWindow) {
  const observers = selectedBufferObservers;
  if (!observers) return;
  const state = observers.get(target ?? FS());
  if (!state) return;
  const w = state.frame!.sel;
  if (w !== state.window) {
    if (state.window) observers.delete(state.window);
    if (w) observers.set(w, state);
    state.window = w;
  }
  const b = w?.buffer ?? null;
  if (b === state.buffer) return;
  state.buffer = b;
  const revision = ++state.revision;
  for (const { added, changed } of state.listeners.values()) {
    // A listener added during dispatch starts at the next change. A nested change
    // dispatches immediately; remaining listeners must not see a stale notification.
    if (added === revision || state.revision !== revision) break;
    try { changed(); } catch (e) { console.error(e); }
  }
}
/* A part of the frame being drawn or selected, or null with no frame. */
const $ = (name: string) => { const f = FS(); return f instanceof Frame ? f.el(name) : null; };

/* The stylesheet a built frame needs, injected once per page. Faces are the board's tokens with Edwin's
   modus values as fallbacks (R9.10); fonts are the page's (R9.11). */
const FRAME_CSS = `
.edwin-frame { --ed-bg: var(--panel, #fbf7f0); --ed-fg: var(--fg, #000000); --ed-dim: var(--muted, #595959); --ed-rule: var(--dot, #c4b8ab);
  --ed-menu-bg: var(--panel-2, #efe9dd); --ed-ml-bg: var(--panel-2, #cab9b2); --ed-ml-inactive: var(--bg, #dfd9cf);
  --ed-cursor: var(--fg, #000000); --ed-cursor-fg: var(--panel, #fbf7f0); --ed-region: var(--accent-soft, #c2bcb5); --ed-match: var(--accent, #79a8ff); --ed-lazy: var(--accent-soft, #c0efff);
  --ed-paren: var(--accent-soft, #7fdfcf); --ed-mismatch: #ffa0a0; --ed-hl: color-mix(in srgb, var(--fg, #000) 7%, transparent); --ed-pulse: var(--accent-soft, #ffdfa0);
  --ed-kw: var(--syn-keyword, #531ab6); --ed-fn: var(--syn-fnname, #721045); --ed-st: var(--syn-string, #3548cf); --ed-dc: var(--syn-docstring, #2a5045); --ed-cm: var(--syn-comment, #7f0000); --ed-co: var(--syn-constant, #0000b0); --ed-pa: var(--muted, #7f7f7f);
  --ed-rb0: var(--syn-keyword, #0000b0); --ed-rb1: var(--syn-comment, #a60000); --ed-rb2: var(--syn-type, #006800); --ed-rb3: var(--syn-variable, #884900); --ed-rb4: var(--syn-builtin, #721045); --ed-rb5: var(--syn-string, #005e8b);
  --ed-font: var(--mono, var(--font-mono, "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace)); --ed-font-ui: var(--sans, var(--font-ui, system-ui, sans-serif));
  display: flex; flex-direction: column; min-width: 0; min-height: 0; position: relative; background: var(--ed-bg); color: var(--ed-fg); font-family: var(--ed-font); box-sizing: border-box; }
.edwin-frame .scheme-result { color: var(--ed-dc); }
.edwin-frame .scheme-error { color: var(--ed-rb1); font-weight: 600; }
.edwin-frame[data-kind="console"] { height: 100%; border: 1px solid var(--ed-rule); border-radius: 6px; overflow: hidden; }
.edwin-frame[data-kind="card"] { background: transparent; }
.edwin-frame { --md-heading: var(--syn-keyword, var(--ed-kw)); --md-code: var(--syn-string, var(--ed-st)); --md-link: var(--syn-fnname, var(--ed-fn)); --md-ref: var(--syn-constant, var(--ed-co)); --md-field: var(--syn-variable, var(--ed-rb3)); --md-table: var(--syn-type, var(--ed-rb2));
  --md-task-todo: var(--syn-keyword, var(--ed-kw)); --md-task-next: var(--syn-fnname, var(--ed-fn)); --md-task-waiting: var(--syn-type, var(--ed-rb2)); --md-task-done: var(--muted, var(--ed-dim)); --md-priority: var(--syn-constant, var(--ed-co));
  --md-markup: var(--muted, var(--ed-dim)); --md-quote: var(--muted, var(--ed-dim)); --md-list: var(--syn-keyword, var(--ed-kw)); --md-tag: var(--syn-constant, var(--ed-co)); --md-date: var(--syn-constant, var(--ed-co)); --md-checkbox: var(--syn-constant, var(--ed-co)); --md-image: var(--syn-docstring, var(--ed-dc)); --md-anchor: var(--muted, var(--ed-dim)); }
.edwin-frame .ed-menubar { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 4px; padding: 4px 8px; background: var(--ed-menu-bg); border-bottom: 1px solid var(--ed-rule); font-family: var(--ed-font-ui); font-size: 13px; color: var(--ed-dim); }
.edwin-frame .ed-menubar .name { font-weight: 600; letter-spacing: 0.04em; color: var(--ed-fg); margin-right: 6px; }
.edwin-frame .ed-menubar button { font: inherit; color: inherit; background: transparent; border: 1px solid transparent; border-radius: 4px; padding: 2px 8px; cursor: pointer; display: inline-flex; gap: 6px; align-items: baseline; }
.edwin-frame .ed-menubar button:hover { background: var(--ed-bg); border-color: var(--ed-rule); }
.edwin-frame .ed-menubar kbd { font-family: var(--ed-font); font-size: 11px; color: var(--ed-dim); }
.edwin-frame .ed-menubar .spacer { flex: 1; }
@media (pointer: coarse) { .edwin-frame .ed-menubar button { min-height: 44px; min-width: 44px; } }
.edwin-frame .ed-windows { flex: 1; min-height: 0; display: flex; flex-direction: column; min-width: 0; }
.edwin-frame .ed-windows > * { flex: 1; min-height: 0; min-width: 0; }
.edwin-frame .split { display: flex; min-height: 0; min-width: 0; }
.edwin-frame .split.v { flex-direction: column; }
.edwin-frame .split.h { flex-direction: row; }
.edwin-frame .split > * { flex: 1; min-height: 0; min-width: 0; }
.edwin-frame .split.h > * + * { border-left: 1px solid var(--ed-rule); }
.edwin-frame .win { display: flex; flex-direction: column; min-height: 0; min-width: 0; position: relative; }
.edwin-frame .text { flex: 1; min-height: 0; overflow: hidden; position: relative; margin: 0; padding: 6px 10px 6px 12px; font-size: var(--text-size, 14px); line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 8; cursor: text; user-select: none; -webkit-user-select: none; }
.edwin-frame .text.nowrap { white-space: pre; overflow-x: auto; overflow-wrap: normal; }
.edwin-frame .text.nowrap .ln { width: max-content; min-width: 100%; }
.edwin-frame .ln { min-height: 1.5em; }
/* The browser shapes each same-face/selection run as a unit, not across its cursor or style
   boundary. The browser uses the font's own advances for each isolated run. */
.edwin-frame .ln, .edwin-frame .mb { font-variant-ligatures: var(--ligatures, normal); font-kerning: none; }
.edwin-frame .ln > span, .edwin-frame .mb > span { unicode-bidi: isolate; }
.edwin-frame .inline-assets img { display: block; }
.edwin-frame .inline-image-note { color: var(--ed-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.edwin-frame .win.selected .ln.cl { background: var(--ed-hl); }
.edwin-frame .text.numbers .ln { position: relative; padding-left: calc(var(--gw, 2) * 1ch + 2ch); }
.edwin-frame .text.numbers .ln::before { content: attr(data-n); position: absolute; left: 0; width: calc(var(--gw, 2) * 1ch); text-align: right; color: var(--ed-dim); font-variant-numeric: tabular-nums; }
.edwin-frame .text.numbers .ln.cl::before { color: var(--ed-fg); font-weight: 500; }
.edwin-frame .rg { background: var(--ed-region); }
.edwin-frame .lz { background: var(--ed-lazy); }
.edwin-frame .im { background: var(--ed-match); }
.edwin-frame .pm { background: var(--ed-paren); }
.edwin-frame .px { background: var(--ed-mismatch); }
.edwin-frame .text :is(.rg, .lz, .pm, .cursor-secondary):not(#_) { color: var(--ed-fg); }
.edwin-frame .text .im:not(#_) { color: var(--panel, #000000); }
.edwin-frame .text .px:not(#_) { color: #000000; }
.edwin-frame .text .cursor-secondary { display: inline; background: var(--cursor-secondary, var(--accent-soft, #d5c0e4)); box-shadow: inset 0 0 0 1px currentColor; }
.edwin-frame .cur { --ed-cursor-paint: var(--ed-cursor); background: var(--ed-cursor-paint); color: var(--ed-cursor-fg) !important; border-radius: 1px; }
.edwin-frame .cur.bar { background: transparent; color: inherit !important; box-shadow: inset 2px 0 0 var(--ed-cursor-paint); border-radius: 0; }
.edwin-frame .cur.hbar { background: transparent; color: inherit !important; box-shadow: inset 0 -3px 0 var(--ed-cursor-paint); border-radius: 0; }
.edwin-frame .cur.half { background: linear-gradient(transparent 55%, var(--ed-cursor-paint) 55%); color: inherit !important; }
.edwin-frame .cur.ghost, .edwin-frame.unfocused .text .cur { background: transparent; color: inherit !important; box-shadow: inset 0 0 0 1.5px var(--ed-cursor-paint); }
:root[data-evil-state="insert"] .edwin-frame:not(.unfocused) .win.selected .cur { --ed-cursor: var(--syn-type, #006800); }
:root[data-evil-state="emacs"] .edwin-frame:not(.unfocused) .win.selected .cur { --ed-cursor: var(--accent, #005e8b); }
:root[data-evil-state="visual"] .edwin-frame:not(.unfocused) .win.selected .cur { --ed-cursor: var(--syn-variable, #884900); background: transparent; color: inherit !important; box-shadow: inset 0 0 0 1.5px var(--ed-cursor-paint); }
:root[data-evil-state="replace"] .edwin-frame:not(.unfocused) .win.selected .cur { --ed-cursor: var(--syn-comment, #a60000); }
.edwin-frame .kw { color: var(--ed-kw); font-weight: 500; }
.edwin-frame .fn { color: var(--ed-fn); font-weight: 500; }
.edwin-frame .st { color: var(--ed-st); }
.edwin-frame .dc { color: var(--ed-dc); font-style: italic; }
.edwin-frame .cm { color: var(--ed-cm); font-style: italic; }
.edwin-frame .co, .edwin-frame .nu, .edwin-frame .qu { color: var(--ed-co); }
.edwin-frame .pa { color: var(--ed-pa); }
.edwin-frame .pa.d0 { color: var(--ed-rb0); } .edwin-frame .pa.d1 { color: var(--ed-rb1); } .edwin-frame .pa.d2 { color: var(--ed-rb2); } .edwin-frame .pa.d3 { color: var(--ed-rb3); } .edwin-frame .pa.d4 { color: var(--ed-rb4); } .edwin-frame .pa.d5 { color: var(--ed-rb5); }
.edwin-frame .avy { background: var(--syn-variable, #ffc000); color: var(--panel, #000000); font-weight: 700; border-radius: 2px; }
.edwin-frame .ln.pulse { animation: edwin-pulse 0.45s ease-out; }
@keyframes edwin-pulse { from { background: var(--ed-pulse); } to { background: transparent; } }
.edwin-frame .text.centered .ln { max-width: calc(var(--center-cols, 100) * 1ch); margin-inline: auto; }
.edwin-frame .header-line { flex-shrink: 0; padding: 2px 10px 2px 12px; background: var(--ed-ml-inactive); color: var(--ed-dim); font-size: 13px; line-height: 1.5; white-space: pre; overflow: hidden; text-overflow: ellipsis; border-bottom: 1px solid var(--ed-rule); }
.edwin-frame .modeline { display: flex; gap: 0 2ch; flex-wrap: wrap; align-items: center; padding: 2px 10px 2px 2px; background: var(--ed-ml-bg); color: var(--ed-fg); font-size: 13px; line-height: 1.5; white-space: pre; font-variant-numeric: tabular-nums; border-top: 1px solid var(--ed-rule); }
.edwin-frame .ml-tag { font-family: var(--ed-font-ui); font-weight: 600; font-size: 12px; letter-spacing: 0.08em; padding: 0 8px; border-radius: 3px; background: var(--accent, #3548cf); color: var(--panel, #ffffff); margin-left: 2px; }
.edwin-frame .ml-tag[data-state="insert"] { background: var(--syn-type, #006800); }
.edwin-frame .ml-tag[data-state="visual"] { background: var(--syn-variable, #884900); }
.edwin-frame .ml-tag[data-state="replace"] { background: var(--syn-comment, #a60000); }
.edwin-frame .ml-tag[data-state="operator"] { background: var(--muted, #595959); }
.edwin-frame .ml-tag[data-state="motion"] { background: var(--syn-string, #005e8b); }
.edwin-frame .ml-tag[data-state="emacs"] { background: var(--syn-constant, #531ab6); }
.edwin-frame .ml-state { color: var(--ed-dim); margin-left: 8px; }
.edwin-frame .ml-name { font-weight: 600; }
.edwin-frame .ml-pos, .edwin-frame .ml-mode { color: var(--ed-dim); }
.edwin-frame .ml-extra { color: var(--syn-comment, #a60000); font-weight: 500; }
.edwin-frame .ml-sync { color: var(--syn-comment, #a60000); font-weight: 600; }
.edwin-frame .ml-cmd { margin-left: auto; color: var(--ed-fg); font-weight: 500; min-width: 6ch; text-align: right; }
.edwin-frame .win:not(.selected) .modeline { background: var(--ed-ml-inactive); color: var(--ed-dim); }
.edwin-frame .win:not(.selected) .ml-tag { opacity: 0.55; }
.edwin-frame.unfocused .modeline { opacity: 0.85; }
.edwin-frame.bell .win.selected .modeline { animation: edwin-bell 0.18s ease-out; }
@keyframes edwin-bell { from { background: var(--syn-comment, #a60000); color: var(--ed-cursor-fg); } }
.edwin-frame .ed-echo { min-height: 1.5em; padding: 3px 10px 5px; font-size: 13.5px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ed-fg); max-height: 50%; overflow-y: auto; flex-shrink: 0; }
.edwin-frame .ed-echo .prompt { color: var(--ed-fn); font-weight: 500; }
.edwin-frame .ed-echo .miniline { display: flex; align-items: baseline; gap: 0; }
.edwin-frame .ed-echo .mb { flex: 1; min-width: 0; }
.edwin-frame .ed-echo .cc { color: var(--ed-dim); min-width: 7ch; font-variant-numeric: tabular-nums; }
.edwin-frame .ed-echo .flash { color: var(--ed-co); margin-left: 1ch; }
.edwin-frame .ed-echo .cands { display: flex; flex-direction: column; margin-top: 3px; border-top: 1px solid var(--ed-rule); padding-top: 3px; }
.edwin-frame .ed-echo .cand, .edwin-frame .corfu .cand { display: flex; gap: 2ch; padding: 0 6px; border-radius: 3px; white-space: pre; overflow: hidden; }
.edwin-frame .ed-echo .cand .cl { flex: 0 0 auto; min-width: 24ch; }
.edwin-frame .ed-echo .cand .cl b, .edwin-frame .corfu .cand .cl b { color: var(--ed-co); font-weight: 600; }
.edwin-frame .ed-echo .cand .ca, .edwin-frame .corfu .cand .ca { color: var(--ed-dim); overflow: hidden; text-overflow: ellipsis; }
.edwin-frame .corfu .cand .ca { margin-left: auto; }
.edwin-frame .ed-echo .cand.sel, .edwin-frame .corfu .cand.sel { background: var(--ed-region); }
.edwin-frame .ed-echo .wkp { color: var(--ed-dim); margin-right: 2ch; }
.edwin-frame .ed-echo .wk { display: inline-flex; gap: 0.75ch; margin-right: 2.5ch; white-space: nowrap; }
.edwin-frame .ed-echo .wk kbd { font-family: var(--ed-font); color: var(--ed-kw); font-weight: 600; }
.edwin-frame .corfu { position: absolute; z-index: 5; background: var(--ed-bg); border: 1px solid var(--ed-rule); border-radius: 4px; box-shadow: 0 8px 24px -12px rgb(20 24 36 / 0.5); font-size: 13px; line-height: 1.5; padding: 3px; max-width: min(60ch, 90%); min-width: 20ch; }
.edwin-frame .snipe { position: absolute; inset: 0; pointer-events: none; z-index: 4; }
.edwin-frame .snipe div { position: absolute; background: var(--syn-variable, #ffc000); opacity: 0.45; border-radius: 2px; }
.edwin-frame .ed-presence { position: absolute; inset: 0; pointer-events: none; z-index: 3; overflow: hidden; }
.edwin-frame .ed-presence .pc { position: absolute; width: 2px; border-radius: 1px; }
.edwin-frame .ed-presence .pc span { position: absolute; left: 0; bottom: 100%; font: 10px var(--ed-font-ui); line-height: 1.3; padding: 0 4px; border-radius: 3px 3px 3px 0; color: #fff; white-space: nowrap; }
.edwin-frame .ed-presence .pr { position: absolute; opacity: 0.3; border-radius: 2px; }
.edwin-frame .ed-presence .faded { transition: opacity 0.6s; opacity: 0; }
.edwin-frame .ed-input { position: absolute; left: 0; bottom: 0; width: 1px; height: 1px; opacity: 0; border: 0; padding: 0; font-size: 16px; resize: none; pointer-events: none; }
`;

/* ---------- text primitives (0-based internally; Lisp sees 1-based) ---------- */
type InlineTarget = { source: EdBuffer; view: EdBuffer; window: EdWindow; frame: EdFrame | null; generation: number; ver: number; point: number; failed?: boolean; list?: ListLanguage };
type RawLanguage = { view: Buffer; range: EdTextViewRange | null; revision: number; ownerId: EdBuffer['id']; start: number; end: number };
type ListLanguage = { item: EdListOccurrence; valid: () => boolean; mode: string; raw?: RawLanguage;
  draft?: { rope: EdRopeWindow; ops: EdAppliedOp[]; units: number; published?: () => void } };
const rawListReaders = new WeakMap<EdBuffer, Map<number, RawLanguage>>();
const rawLanguageBuffers = new WeakSet<EdBuffer>();
let inlineRunning: InlineTarget | null = null;
function inlineSource(b: EdBuffer) { return inlineRunning?.view === b && !inlineRunning.list ? inlineRunning.source : null; }
function listLanguageDisplay(b: EdBuffer) { return inlineRunning?.view === b && inlineRunning.list ? inlineRunning.source : null; }

function boundedListOccurrence(display: EdBuffer) {
  const o = listOccurrence(display), q = display.restriction;
  if (!o || !q) return o;
  const offset = o.start - o.base;
  return { ...o, lo: Math.max(o.lo, q.s + offset), hi: Math.min(o.hi, q.e + offset) };
}

// Edit ranges, unlike motion keys, use natural line endpoints and must fit
// in the active hit. A slice boundary is neither a line break nor EOF.
function resolveListLineRange(b: EdBuffer, resolve: EdListLineRangeResolver, requested?: readonly [number, number]): [number, number] | null {
  const typed = inBufferEditPlan(b) && editReplay!.handler ? editReplay : undefined;
  const context = typed?.pin.buffer ?? b;
  const t = inlineRunning?.view === context && inlineRunning.list ? inlineRunning : null;
  const display = t?.source ?? context;
  if (!display.excerptList) return null;
  const command = listCommands.get(display), language = t?.list;
  const item = language?.item ?? command?.occ ?? listOccurrence(display);
  if (!item) return denyList(display, 'No live excerpt at point: cannot edit a line');
  let lo = b.restriction?.s ?? 0, hi = b.restriction?.e ?? b.rope.length;
  let owner = b, rope = b.rope, offset = 0;
  if (!language || language.raw) {
    owner = item.source;
    rope = owner.rope;
    const draft = language ? language.draft : command?.draft;
    offset = language ? item.lo : item.start - item.base;
    if (draft?.ops.length || typed?.ops.length) {
      rope = rope.fork();
      if (draft) for (const [pos, del, ins] of draft.ops) rope.splice(pos, del.length, ins);
      if (typed) for (const [pos, del, ins] of typed.ops) rope.splice(pos + offset, del.length, ins);
    }
    lo = Math.max(lo, item.lo - offset);
    hi = Math.min(hi, item.hi - offset + rope.length - owner.rope.length);
  }
  if (requested && requested.some(p => p < lo || p > hi))
    return denyList(display, 'The requested line edit extends beyond the accessible occurrence');
  const [a, z] = resolve(rope, offset, owner);
  if (Math.min(a, z) - offset < lo || Math.max(a, z) - offset > hi)
    return denyList(display, 'The requested line edit extends beyond the accessible occurrence');
  return [a - offset, z - offset];
}
function rawListReader(display: EdBuffer, item: EdListOccurrence) {
  let readers = rawListReaders.get(display);
  if (!readers) rawListReaders.set(display, readers = new Map());
  const { id, source, lo: start, hi: end } = item;
  let raw = readers.get(id);
  if (!raw || raw.ownerId !== source.id || raw.view.mode !== source.mode) {
    const view = new Buffer(' *excerpt language*', false);
    raw = { view, range: null, revision: source.ver, ownerId: source.id, start, end };
    const context = raw;
    view.mode = source.mode;
    rawLanguageBuffers.add(view);
    const rope = globalThis.Rope.view(() => context.range);
    Object.defineProperty(view, 'rope', { get: () => rope, set: () => denyList(display, 'Cannot replace the rope of an excerpt language context') });
    if (readers.size >= 16) readers.delete(readers.keys().next().value!);
    readers.set(id, raw);
  } else if (raw.revision !== source.ver || raw.start !== start || raw.end !== end) {
    raw.start = start; raw.end = end;
    raw.revision = source.ver; raw.view.ver++;
    invalidateExcerptSyntax(raw.view);
  }
  return raw;
}

function listLanguageTarget(display: EdBuffer, window: EdWindow): InlineTarget | null {
  const item = boundedListOccurrence(display);
  if (!item || item.source.fileFormat?.binary || item.hi < item.lo) return null;
  const { source } = item, pt = item.start + display.pt - item.base;
  const nested = fenceContext(source, pt);
  const raw = nested ? undefined : rawListReader(display, item), view = nested ?? raw!.view;
  view.evilState = display.evilState;
  return { source: display, view, window, frame: E.frame, generation: selectionGeneration, ver: display.ver, point: display.pt,
    list: { item, raw, valid: listLease(display, true), mode: source.mode } };
}
function listFenceAccess(view: EdBuffer, item: EdListOccurrence) {
  const r = activeExcerpt(view)?.range;
  if (!r) return null;
  const len = excerptLength(r);
  let s = 0, e = len;
  if (item.lo > excerptPhysical(r, 0) || item.hi < excerptPhysical(r, len)) {
    // Keep only logical gaps with their exact inverse inside the raw slice.
    const bound = (x: number, after: boolean) => {
      let a = 0, z = len + 1;
      while (a < z) {
        const m = a + ((z - a) >> 1), p = excerptPhysical(r, m);
        if (p < x || after && p === x) a = m + 1; else z = m;
      }
      return a;
    };
    s = bound(item.lo, false); e = bound(item.hi, true) - 1;
  }
  return s <= e ? { s, e } : null;
}

/* A synchronous reader for candidates and other non-editing queries. It is
   never selected or given a writable draft. */
function readListLanguage<T>(display: EdBuffer, f: (reader: EdBuffer, toDisplay: (p: number) => number) => T): T | null {
  const active = inlineRunning?.list && inlineRunning.source === display ? inlineRunning : null, window = selWin();
  const t = active ?? (window?.buffer === display ? listLanguageTarget(display, window) : null);
  if (!t) return null;
  const { view } = t, { item, raw } = t.list!, offset = item.base - item.start;
  const range = raw ? null : readableExcerptDraft(view)?.body ?? activeExcerpt(view)?.range;
  const toDisplay = (p: number) => (range ? excerptPhysical(range, p) : item.lo + p) + offset;
  if (active) return f(view, toDisplay);
  const physical = display.pt - offset;
  const access = raw ? { s: 0, e: item.hi - item.lo } : listFenceAccess(view, item);
  const point = range ? excerptLogical(range, physical) : physical - item.lo;
  if (!access || point === null || point < access.s || point > access.e) return null;
  const { pt, restriction, locals } = view;
  if (raw) {
    raw.range = { rope: item.source.rope, start: item.lo, end: item.hi };
    view.locals = item.source.locals;
  }
  view.pt = point; view.restriction = access;
  try { return f(view, toDisplay); }
  finally {
    if (raw) raw.range = null;
    view.pt = pt; view.restriction = restriction; view.locals = locals;
  }
}

function stageRawLanguage(t: InlineTarget, ops: EdEditOp[]) {
  const l = t.list!, { lo, hi, source } = l.item;
  checkInlineTarget(t);
  if (E.current !== t.view || timerActive || excerptCallbackOutsideCommand || source.readOnly || t.source.readOnly)
    return denyList(t.source, 'Excerpt language editing requires a writable occurrence');
  const b = l.raw!.view;
  const d: NonNullable<ListLanguage['draft']> = l.draft ??= { rope: source.rope.stage(lo, hi), ops: [], units: 0 };
  d.published = undefined;
  const result: EdAppliedOp[] = [];
  for (const [pos, del, ins] of ops) {
    const n = typeof del === 'string' ? del.length : del;
    checkRestriction(b, pos, pos + n);
    const removed = stageMappedSplice(d, d.rope, lo, lo + d.rope.local.length, lo + pos, del, ins, why => denyList(t.source, why));
    if (!n && !ins) continue;
    l.raw!.range = { rope: d.rope.local, start: 0, end: d.rope.local.length };
    logEdit(b, pos, removed, ins, true);
    shiftMarkers(b, pos, n, ins.length);
    invalidateExcerptSyntax(b);
    result.push([pos, removed, ins]);
  }
  return result;
}

/* Use the same decoder and structural validation as a focused fence, but
   return physical operations for the list's single-owner transaction. */
function listFencePlan(display: EdBuffer, item: EdListOccurrence, c: EcExcerptCommand) {
  const d = c.draft, offset = item.base - item.start;
  let range = d?.body ?? activeExcerpt(c.view)?.range;
  let ops: EdEditOp[] = [];
  if (d?.ops.length && (d.bounds.terminator || excerptLength(d.body))) {
    const next = parseExcerptDraft(c, d);
    if (next.end !== d.body.end || next.terminator !== d.terminator)
      return denyList(display, 'Edit would change the structural line ending');
    ops = d.ops.map(([p, del, ins]): EdEditOp => [p + offset, del, ins]);
  } else range = activeExcerpt(c.view)?.range;
  return { ops, point: (p: number) => range && p >= 0 && p <= excerptLength(range)
    ? excerptPhysical(range, p) + offset : denyList(display, 'Point would leave the logical fence body') };
}
function planListFenceOps(display: EdBuffer, reader: EdBuffer, ops: EdEditOp[]) {
  const item = boundedListOccurrence(display);
  if (!item || reader.excerpt?.source !== item.source || E.current !== display)
    return denyList(display, 'The fence is not in the active excerpt');
  const view = fenceContext(item.source, item.start + display.pt - item.base);
  if (!view || excerptBounds(view)?.open !== excerptBounds(reader)?.open || excerptCommands.has(view))
    return denyList(display, 'The selected fence is unavailable');
  const access = listFenceAccess(view, item);
  if (!access) return denyList(display, 'No accessible code in this occurrence');
  const c = openExcerptCommand(view)!;
  const saved = view.restriction;
  view.restriction = access;
  try {
    // Request checked encoding, which preserves unchanged Markdown prefixes;
    // the list's writer does the final recheck.
    stageExcerptOps(c, ops, () => {});
    return listFencePlan(display, item, c);
  } finally {
    discardExcerptDraft(c); excerptCommands.delete(view); view.restriction = saved;
  }
}
/* Columns use displayed text (UTF-16 units with 8-column tab stops), but
   points always use the command buffer. Read newly staged rows, too. */
function displayedColumn(b: EdBuffer) {
  const r = inlineSource(b) && (readableExcerptDraft(b)?.body ?? activeExcerpt(b)?.range);
  return r ? column(r.rope, excerptPhysical(r, b.pt)) : column(b.rope, b.pt);
}
function pointAtDisplayedColumn(b: EdBuffer, col: number) {
  const r = inlineSource(b) && (readableExcerptDraft(b)?.body ?? activeExcerpt(b)?.range);
  if (!r) {
    const t = b.rope, end = physicalContentEnd(t, eol(t, b.pt));
    return clampPoint(b, Math.min(end, posAtColumn(t, bol(t, b.pt), col)));
  }
  const p = excerptPhysical(r, b.pt), t = r.rope;
  const end = Math.min(r.end, physicalContentEnd(t, eol(t, p)));
  const logical = excerptLogical(r, Math.min(end, posAtColumn(t, bol(t, p), col)));
  if (logical === null || clampPoint(b, logical) !== logical)
    return signal('user-error', 'The displayed column crosses the logical fence body');
  return logical;
}
function inlineBodyAt(source: EdBuffer, pt = source.pt) {
  if (source.excerpt || source.excerptList || source.fileFormat?.binary || source.minibuf) return null;
  if (!pt) return null; // No fence body can include the first character of its note.
  const bounds = hooks.fenceBody?.(source, pt);
  if (!bounds || pt < bounds.start || pt > bounds.end || pt >= bounds.close ||
      !accessibleFence(source, bounds, physicalContentEnd(source.rope, eol(source.rope, bounds.close)))) return null;
  return bounds;
}
function inlineTarget(source: EdBuffer): InlineTarget | null {
  const window = selWin();
  if (!window || window.buffer !== source || E.mini) return null;
  if (source.excerptList) return listLanguageTarget(source, window);
  const view = fenceContext(source, source.pt);
  if (!view) return null;
  view.evilState = source.evilState;
  return { source, view, window, frame: E.frame, generation: selectionGeneration, ver: source.ver, point: source.pt };
}
function fenceContext(source: EdBuffer, pt: number) {
  const bounds = inlineBodyAt(source, pt);
  if (!bounds) return null;
  let oldest: EdBuffer | undefined, count = 0, view: EdBuffer | undefined;
  for (const v of sourceExcerpts.get(source) ?? []) if (inlineFacades.has(v)) {
    if (excerptBounds(v)?.open === bounds.open) { view = v; break; }
    oldest ??= v; count++;
  }
  if (!view) {
    const mode = languageMode(bounds.lang);
    if (!mode) return null;
    if (count >= 8 && oldest) retireExcerpt(oldest);
    view = createFenceFacade(source, bounds, ' *fence context*', true, mode);
  }
  return view;
}
function inlineStillHere(t: InlineTarget) {
  if (t.list) {
    const { item, valid, mode } = t.list, now = boundedListOccurrence(t.source);
    return valid() && now?.source === item.source && now.lo === item.lo && now.hi === item.hi &&
      now.start === item.start && now.base === item.base && now.end === item.end &&
      item.source.mode === mode && (!!t.list.raw || !!excerptBounds(t.view));
  }
  return t.generation === selectionGeneration && t.window === selWin() && t.window.buffer === t.source && t.frame === E.frame &&
    t.source.ver === t.ver && t.source.pt === t.point && !!excerptBounds(t.view);
}
function checkInlineTarget(t: InlineTarget) {
  if (t.list) {
    if (!inlineStillHere(t)) denyList(t.source, 'Language command cancelled: its occurrence, source, point or window changed');
    return;
  }
  if (!inlineStillHere(t)) denyExcerpt(t.view, 'Fence command cancelled: its source, point or window changed');
}
// Cross-key sessions may move point inside the occurrence. They must renew this
// lease after their own edit; focus leaving and returning is still a cancellation.
function captureFenceTarget(): ((current?: EdBuffer) => boolean) | null {
  const list = listLanguageDisplay(E.current);
  if (list) return captureListTarget(list);
  if (E.current.excerptList) return listLease(E.current, false);
  const b = E.current, view = b.excerpt ? b : inlineTarget(b)?.view;
  const source = view?.excerpt?.source, window = selWin();
  if (!view || !source || !window) return null;
  const gen = selectionGeneration, ver = source.ver, inline = inlineFacades.has(view);
  return (current = inputBuffer()) => {
    const owner = view.excerpt?.source, state = activeExcerpt(view);
    if (gen !== selectionGeneration || !owner || owner.ver !== ver || !state || window !== selWin()) return false;
    return inline ? window.buffer === owner && (current === owner || current === view) &&
      owner.pt < state.bounds.close && excerptLogical(state.range, owner.pt) !== null :
      window.buffer === view && current === view;
  };
}
function pendingFenceInput() {
  // Place pickers that snapshot an independent target perform their own identity
  // checks; e.g. bookmark-set may still record its original, unavailable place.
  const target = inlineRunning?.view === E.current && inlineRunning.list ? inlineRunning : null;
  if (target) return () => checkInlineTarget(target);
  if (E.current.excerptList) {
    // Display searches can move point across hits. Their input target pins the
    // list revision and window instead; an editing command still pins one hit.
    if (commandInput?.listSearch === E.current) return null;
    const b = E.current, check = listLease(b, true);
    return () => { if (!check()) denyList(b, 'Excerpt command cancelled: its occurrence, source or window changed'); };
  }
  if (!E.current.excerpt || L.prop(E.thisCommand, 'captures-picker-target')) return null;
  const valid = captureFenceTarget(), b = E.current;
  return valid && (() => { if (!valid()) denyExcerpt(b, 'Fence command cancelled: its source or window changed'); });
}

const restrictionEpochs = new WeakMap<EdBuffer, number>();
class BufferEditTarget implements EdBufferEditTarget {
  readonly buffer = E.current;
  readonly version = this.buffer.ver;
  private readonly rope = this.buffer.rope;
  private readonly list = this.buffer.excerptList;
  private readonly restriction = this.buffer.restriction;
  private readonly restrictionEpoch = restrictionEpochs.get(this.buffer);
  private readonly low = this.restriction?.s;
  private readonly high = this.restriction?.e;
  private readonly window = selWin();
  private readonly shown = this.window?.buffer;
  private readonly frame = E.frame;
  private readonly mini = this.buffer === E.minibuf ? E.mini : null;
  private readonly generation = selectionGeneration;
  private readonly fence = inBufferEditPlan(this.buffer) ? null : captureFenceTarget();
  __print() { return '#<buffer-edit-target>'; }
  live(staged = false) {
    const b = this.buffer;
    return (E.current === b || editReplay?.pin === this && E.current === editReplay.draft) &&
      this.generation === selectionGeneration && E.frame === this.frame && selWin() === this.window &&
      this.window?.buffer === this.shown && b.ver === this.version &&
      (b.rope === this.rope || staged && !!this.list && b.excerptList === this.list && !!readableListDraft(b)) &&
      (staged || restrictionEpochs.get(b) === this.restrictionEpoch &&
        b.restriction === this.restriction && b.restriction?.s === this.low && b.restriction?.e === this.high) &&
      (this.mini ? E.mini === this.mini && b === E.minibuf :
        this.fence ? this.fence(b) : inBufferEditPlan(b) || editReplay?.outer?.draft === b || E.buffers.includes(b));
  }
  validate(staged = false) {
    if (!this.live(staged)) signal('user-error', this.fence ?
      'Fence command cancelled: its source or window changed' : 'Edit target changed before publication');
  }
}
const captureBufferEditTarget = () => new BufferEditTarget();
// The command owns a draft of one occurrence, never an independent history.
type EcExcerptCommand = {
  view: EdBuffer; source: EdBuffer; ver: number; viewVer: number; rope: Rope;
  window: EdWindow | null; frame: EdFrame | null; generation: number;
  pt: number; mark: number | null; active: boolean; visual: EdBuffer['visual'];
  evilState: EdBuffer['evilState'];
  name: SchemeValue; draft?: EcExcerptDraft; attempted?: boolean; failed?: boolean; committing?: boolean; sealed?: boolean;
  guard?: (() => boolean) | null; sharedHistory?: EdGuardHistory; historyUndo?: boolean; delivered?: number;
  afterEdit?: (() => void)[];
  validation?: LocalTextTransaction; stagedCoordinates?: EcExcerptDraft;
};
type EcMaterialization = { op: number; open: number; terminator: string };
// Replay permits these precise hidden units, never an arbitrary edit in a gap.
type EcSpliceBoundary = [before: number, after: number] | 'row-starts';
type EcSpliceSpan = [start: number, end: number];
// Each end is the source image of a logical gap, not the edge of a
// physical edit (which may include prefixes or the structural terminator).
type EcSpliceProjection = { token: number; before: EcSpliceSpan; after: EcSpliceSpan };
type EcExcerptMarkers = WeakMap<EdMarker | EdTempMarker, [pos: number, dead: boolean, to: number, binding: number | undefined]>;
type EcExcerptReplay = LocalMove & { from?: EcSpliceSpan; to?: EcSpliceSpan; back?: EcExcerptMarkers; lost?: EcExcerptMarkers };
const excerptProjections = new WeakMap<EdLogEntry, EcSpliceProjection>();
// The source edge owns the history without keeping detached views or markers alive.
const excerptMarkerMoves = new WeakMap<EdLogEntry, WeakMap<EdBuffer, [forward?: EcExcerptMarkers, reverse?: EcExcerptMarkers]>>();
const excerptReplayBatches = new WeakMap<EdAppliedOp[], LocalMove[]>();
type EcExcerptDraft = {
  bounds: EdFenceBody; body: EdTextViewRange;
  close: number; terminator: string; ops: EdAppliedOp[]; units: number;
  projectionRows?: number;
  rollback: () => void;
  markerBindings?: DraftMarkerBindings;
  validate?: () => void;
  published?: () => void;
  materialization?: EcMaterialization;
  boundaries?: Map<number, EcSpliceBoundary>;
  projections?: EcSpliceProjection[];
  markerMoves?: Map<number, EcExcerptMarkers>;
  replay?: EcExcerptReplay[];
  move?: { tree: UndoTree<LocalEdge>; from: UndoNode<LocalEdge>; to: UndoNode<LocalEdge>; undo: boolean };
};
// Scheme may catch a primitive's argument error before the writer sees a
// splice. Refusing that write still aborts the command's entire mapped draft.
function failedTextWrite(b: EdBuffer) {
  if (inBufferEditPlan(b) || ownsEditReplay()) editReplay!.failed = true;
  const c = excerptCommands.get(b) ?? listCommands.get(listLanguageDisplay(b) ?? b);
  if (c) c.failed = c.attempted = true;
}
function denyExcerpt(b: EdBuffer, why: string): never {
  const command = excerptCommands.get(b);
  if (command) command.failed = true;
  return refuse(why);
}
// Keep state derived from these exact bytes only if this splice is the last
// change and publication succeeds. Outside a draft the bytes are already live.
function afterTextPublication(b: EdBuffer, f: () => void) {
  const notify = () => notifyPublication(f);
  if (checkedTransaction) {
    const ver = b.ver; checkedTransaction.effects.push(() => { if (b.ver === ver) notify(); }); return;
  }
  if (inBufferEditPlan(b)) { editReplay!.effects.push(notify); return; }
  if (globalThis.EdCursors?.afterPublication?.(b, notify)) return;
  const d = excerptCommands.get(b)?.draft ?? readableListDraft(b) ?? (inlineRunning?.view === b ? inlineRunning.list?.draft : undefined);
  if (d) {
    const previous = d.published;
    d.published = previous ? () => { previous(); notify(); } : notify;
  } else notify();
}

function notifyPublication(f?: () => void) {
  try { f?.(); } catch (e) { reportError(e); }
}

// These effects belong to a successful transaction, even if a later splice
// moves the caret or a source observer advances the revision.
function afterMappedEdit(b: EdBuffer, publish: () => void) {
  if (checkedTransaction) { checkedTransaction.effects.push(publish); return; }
  const command = listCommands.get(listLanguageDisplay(b) ?? b) ?? excerptCommands.get(b);
  if (!command || command.sealed || command.committing) { publish(); return; }
  if (!globalThis.EdCursors?.secondary()) (command.afterEdit ??= []).push(publish);
}
function publishEditEffects(c: EcExcerptCommand | EcListCommand) {
  const effects = c.afterEdit;
  c.afterEdit = undefined;
  if (!effects || c.failed) return;
  const committed = c.committing;
  c.committing = true;
  try { for (const publish of effects) notifyPublication(publish); }
  finally { c.committing = committed; }
}
function checkExcerptSave(b: EdBuffer) {
  const command = excerptCommands.get(b);
  if (command?.attempted && !command.sealed)
    return denyExcerpt(b, 'Cannot save an excerpt in the same command that edits it. Save separately.');
  const { source } = b.excerpt!;
  if (!source) return denyExcerpt(b, EXCERPT_OWNER_GONE);
  if (source.readOnly || source.fileFormat?.binary) return signal('buffer-read-only', source);
}
function openExcerptCommand(b: EdBuffer, name: SchemeValue = false): EcExcerptCommand | undefined {
  const source = b.excerpt!.source;
  if (!source) return undefined;
  const window = selWin();
  const c: EcExcerptCommand = { view: b, source, ver: source.ver, viewVer: b.ver, rope: source.rope,
    window: window?.buffer === b || inlineFacades.has(b) && window?.buffer === source ? window : null, frame: E.frame,
    guard: source.shared ? hooks.guardShared?.(source) ?? null : undefined,
    generation: selectionGeneration,
    pt: b.pt, mark: b.mark, active: b.markActive, visual: b.visual, evilState: b.evilState, name };
  excerptCommands.set(b, c);
  return c;
}
let excerptCallbackOutsideCommand = false;
const EXCERPT_OWNER_GONE = 'This excerpt is unavailable: its source was killed.';
const visitSource = (b: EdBuffer) => b.excerpt?.source ? `Visit ${b.excerpt.source.name} with excerpt-visit-source.` : EXCERPT_OWNER_GONE;
function checkExcerptLocation(c: EcExcerptCommand) {
  const b = c.view, source = c.source;
  if (c.failed || b.excerpt?.source !== source || b.ver !== c.viewVer ||
      source.ver !== c.ver || source.rope !== c.rope ||
      c.window && (c.generation !== selectionGeneration || c.window !== selWin() || c.window.buffer !== (inlineFacades.has(b) ? source : b) || c.frame !== E.frame) ||
      (!inlineFacades.has(b) && !bufferLive(b)) || !bufferLive(source))
    return denyExcerpt(b, `The fence or its source changed during this command. ${visitSource(b)}`);
}
function checkedExcerpt(c: EcExcerptCommand): EdFenceBody {
  const b = c.view, source = c.source;
  checkExcerptLocation(c);
  checkSharedPin(c);
  if (source.fileFormat?.binary || b.readOnly)
    return denyExcerpt(b, `The fence view or ${source.name} is read-only. ${visitSource(b)}`);
  const bounds = excerptBounds(b);
  if (!bounds) return denyExcerpt(b, `The fence is no longer fully accessible. ${visitSource(b)}`);
  return bounds;
}
function checkSharedPin(c: EcExcerptCommand | EcListCommand) {
  if (c.source.shared || c.guard !== undefined) {
    if (!c.source.shared || !c.guard?.())
      return signal('user-error', `${c.source.name}: shared source not at the acknowledged revision; wait for sync or visit the source.`);
  }
}
function excerptCoordinateBackup(c: Pick<EcExcerptCommand, 'view' | 'pt' | 'mark' | 'active' | 'visual'>) {
  const b = c.view, q = b.restriction, low = q?.s, high = q?.e, lastStart = b.lastStart;
  const markers = [...b.markers].map(m => [m, m.pos, m.dead] as const);
  const windows = allWindows().filter(w => w.buffer === b).map(w => [w, w.pt, w.start] as const);
  const properties = b.textProperties && new Map([...b.textProperties].map(([k, spans]) => [k, spans.map(r => ({ ...r }))]));
  return (keep?: DraftMarkerBindings) => {
    b.pt = c.pt; b.markActive = c.active; b.visual = c.visual;
    if (q && b.restriction === q) { q.s = low!; q.e = high!; }
    b.textProperties = properties; b.lastStart = lastStart;
    for (const [w, pt, start] of windows) if (w.buffer === b) { w.pt = pt; w.start = start; }
    for (const [m, pos, dead] of markers) if (b.markers.has(m) && !keep?.has(m as Marker)) { m.pos = pos; m.dead = dead; }
    if (!keep?.has((b as Buffer)._mark as Marker)) b.mark = c.mark;
    b._tab = undefined;
    invalidateExcerptSyntax(b);
  };
}
function invalidateExcerptSyntax(b: EdBuffer) {
  b._lv = -1; b._codeLex = undefined;
  Ed.syntax?.invalidate(b);
}
function beginExcerptDraft(c: EcExcerptCommand): EcExcerptDraft {
  const bounds = checkedExcerpt(c), selected = selWin(), cursors = globalThis.EdCursors;
  if (cursors && selected?.buffer === c.view && cursors.count(selected) > 1)
    return denyExcerpt(c.view, 'Multiple-cursor editing is not available in a fence view');
  // Capture the complete delimiters and their line endings. All edits, including
  // materializing an adjacent body, stay between them in source coordinates.
  const rope = c.rope.stage(Math.max(0, bounds.open - 2), Math.min(c.rope.length, eol(c.rope, bounds.close) + 1));
  const { start, end, projection } = activeExcerpt(c.view)!.range, body = { rope, start, end, projection };
  return c.draft = { bounds, body, close: bounds.close, terminator: bounds.terminator, ops: [], units: 0,
    rollback: excerptCoordinateBackup(c) };
}
function discardExcerptDraft(c: EcExcerptCommand) {
  takeValidation(c)?.rollback();
  const draft = c.draft;
  if (!draft) return;
  c.draft = undefined;
  if (draft.markerBindings) restoreDraftMarkers(c.view, draft.markerBindings);
  draft.rollback();
  scheduleRender();
}
function excerptGap(r: EdPhysicalText, pos: number) {
  return !globalThis.EdOT.splitsPair(r, pos) && !(r.charCodeAt(pos - 1) === 13 && r.charCodeAt(pos) === 10);
}
function safeJoin(left: number, right: number) {
  return !(left === 13 && right === 10 || left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff);
}
function stageMappedSplice(d: {ops: EdAppliedOp[]; units: number}, rope: Rope | EdRopeWindow, start: number, limit: number,
    pos: number, del: number | string, ins: string, reject: (why: string) => never) {
  const n = typeof del === 'string' ? del.length : del, end = pos + n;
  if (!Number.isSafeInteger(pos) || !Number.isSafeInteger(n) || n < 0 || pos < start || end > limit ||
      !excerptGap(rope, pos) || !excerptGap(rope, end))
    return reject('Edit crosses an excerpt, CRLF or Unicode scalar boundary.');
  if (!n && !ins) return '';
  d.units += n + ins.length;
  if (d.units > LOG_UNITS / 2 || d.ops.length >= LOG_EDITS / 2)
    return reject('Excerpt edit exceeds the undo budget.');
  if (!ins.isWellFormed()) return reject('Edit crosses a Unicode scalar boundary.');
  if (typeof del === 'string' && rope.slice(pos, end) !== del)
    return reject('The text to replace in the source no longer matches.');
  const removed = rope.splice(pos, n, ins);
  if (!excerptGap(rope, pos) || !excerptGap(rope, pos + ins.length))
    return reject('Edit joins across a CRLF or Unicode scalar boundary.');
  d.ops.push([pos, removed, ins]);
  return removed;
}
function stageSourceSplice(c: EcExcerptCommand, d: EcExcerptDraft, pos: number, del: number | string, ins: string) {
  const removed = stageMappedSplice(d, d.body.rope, d.body.start, d.close, pos, del, ins,
    why => denyExcerpt(c.view, why + (d.move ? ` ${visitSource(c.view)}` : '')));
  d.close += ins.length - removed.length;
  return removed;
}
function refreshExcerptDraft(c: EcExcerptCommand, d: EcExcerptDraft, first: number) {
  const { rope, start } = d.body;
  const body = excerptRange(rope, start, d.close - d.terminator.length, d.bounds, !d.terminator,
    d.body, d.body.projection ? changedRows(rope, textChanges(d.ops, first)) : undefined);
  if (!body) return denyExcerpt(c.view, `Edit would leave the fence's Markdown container. ${visitSource(c.view)}`);
  d.body = body;
}

function stageProjectedSplice(c: EcExcerptCommand, d: EcExcerptDraft, pos: number, del: number | string, ins: string, term: string) {
  const r = d.body, m = r.projection!, n = typeof del === 'string' ? del.length : del;
  const last = pos + n, i = m.lineAt(pos), j = m.lineAt(last), a = m.at(i), z = m.at(j);
  const aSource = r.start + a.source, from = aSource + pos - a.logical, to = r.start + z.source + last - z.logical;
  const { rope } = r, prefix = d.bounds.prefix, { fenceLinePrefix } = globalThis.EdBabelCore;
  if (!excerptGap(rope, from) || !excerptGap(rope, to))
    return denyExcerpt(c.view, 'Edit crosses a fence, CRLF or Unicode scalar boundary.');
  // Charge the work before reading removed rows or assembling physical text.
  const whole = !term && pos === a.logical && last === z.logical && (!ins || ins.endsWith('\n'));
  let units = d.units + ins.length + term.length + (whole ? z.start - a.start : to - from);
  const charge = (extra: number) => {
    if ((units += extra) > LOG_UNITS / 2) return denyExcerpt(c.view, 'Excerpt edit exceeds the undo budget.');
  };
  charge(0);
  let rows = (d.projectionRows ?? 0) + j - i, final = 0;
  const rowLimit = 2048;
  if (rows > rowLimit) return denyExcerpt(c.view, 'Too many projected rows');
  for (let lf = ins.indexOf('\n'); lf >= 0; lf = ins.indexOf('\n', lf + 1)) {
    if (++rows > rowLimit) return denyExcerpt(c.view, 'Too many projected rows');
    final++;
  }
  d.projectionRows = rows;
  // Splitting at a nonempty line's start leaves the existing text and its
  // original spelling of the prefix together on the right.
  const tail = final > 0 && to < Math.min(r.end, physicalContentEnd(rope, eol(rope, to)));
  const rightEdge = final > 0 && i === j && pos === a.logical && tail && (last === pos || !!d.validate);
  const { minIndent, quotePadding } = d.bounds, limit = excerptPrefixLimit(prefix);
  const spellPrefix = (original: string, leading: string, code: string, tail: boolean) => {
    if (original === prefix) return original;
    // A short list prefix is allowed on a blank row only. Test the whole
    // edited row in that container; elsewhere the bounded head suffices.
    const rest = tail && (minIndent || code.length < limit)
      ? rope.slice(to, Math.min(eol(rope, to), r.end, minIndent ? r.end : to + limit)) : '';
    const body = leading + (minIndent ? code : code.slice(0, limit)) + rest;
    const spells = (head: string) => fenceLinePrefix(head + body, prefix, minIndent, quotePadding) === head.length;
    if (spells(original)) return original;
    // Only the trailing structural spaces can be missing. Fill that width
    // without replacing the older row's spelling of its quote nesting.
    const extra = prefix.length - prefix.lastIndexOf('>') - (original.length - original.lastIndexOf('>'));
    if (extra > 0) {
      const extended = original + ' '.repeat(extra);
      if (spells(extended)) return extended;
    }
    return denyExcerpt(c.view, "Edit cannot preserve the row prefix in the fence's Markdown container.");
  };
  const keepRight = j > i && (!d.validate || tail || last === z.logical);
  const paired = keepRight ? j - i - 1 : j - i;
  // Price the actual spelling of each prefix. Store only bounded references
  // until the entire physical replacement (including deletions) fits.
  const heads: string[] = [];
  let before = 0, after = 0, separate = false, firstHead = '';
  for (let k = 0, p = 0; k <= final; k++) {
    if (whole && k === final) break; // The surviving right row keeps its own prefix.
    const end = k === final ? ins.length : ins.indexOf('\n', p);
    let head: string;
    if (k === 0 && !whole) {
      const old = rope.slice(r.start + a.start, aSource);
      const first = term || rightEdge ? prefix : pos === a.logical
        ? spellPrefix(old, '', ins.slice(p, end), !final)
        : minIndent && old !== prefix ? spellPrefix(old, rope.slice(aSource, from), ins.slice(p, end), !final) : old;
      let shared = 0;
      while (shared < old.length && shared < first.length && old[shared] === first[shared]) shared++;
      before = old.length - shared; after = first.length - shared;
      separate = pos !== a.logical && (before !== 0 || after !== 0);
      charge(before + after);
      firstHead = first.slice(shared);
      head = separate ? '' : firstHead;
    } else {
      const l = whole ? d.validate && i + k < j && m.at(i + k)
        : k === final && (keepRight || rightEdge) ? z : k <= paired && m.at(i + k);
      head = l ? spellPrefix(rope.slice(r.start + l.start, r.start + l.source), '', ins.slice(p, end), !whole && k === final) : prefix;
      charge(head.length);
    }
    heads.push(head);
    p = end + 1;
  }
  let removed = '';
  for (let k = i, p = pos; p < last; k++) {
    const l = m.at(k), e = Math.min(last, k + 1 < m.count ? m.at(k + 1).logical : m.length);
    removed += rope.slice(r.start + l.source + p - l.logical, r.start + l.source + e - l.logical);
    p = e;
  }
  if (typeof del === 'string' && removed !== del)
    return denyExcerpt(c.view, 'The text to replace in the fence view no longer matches.');
  let encoded = '';
  for (let k = 0, p = 0; k < heads.length; k++) {
    const end = k === final ? ins.length : ins.indexOf('\n', p) + 1;
    encoded += heads[k] + ins.slice(p, end);
    p = end;
  }
  if (whole) {
    stageSourceSplice(c, d, r.start + a.start, z.start - a.start, encoded);
    (d.boundaries ??= new Map()).set(d.ops.length - 1, 'row-starts');
    return removed;
  }
  if (separate) {
    // Leave unchanged code (e.g. a literal tab) in place when a formerly
    // blank list row needs a full continuation now.
    stageSourceSplice(c, d, aSource - before, before, firstHead);
    (d.boundaries ??= new Map()).set(d.ops.length - 1, [before, after]);
    stageSourceSplice(c, d, from + after - before, to - from, encoded + term);
  } else {
    const at = from - before;
    stageSourceSplice(c, d, at, to - at, encoded + term);
    if (before || after) (d.boundaries ??= new Map()).set(d.ops.length - 1, [before, after]);
  }
  return removed;
}

function stageExcerptOps(c: EcExcerptCommand, ops: EdEditOp[], validate?: () => void) {
  if (c.draft) checkedExcerpt(c);
  const d = c.draft ?? beginExcerptDraft(c), b = c.view;
  if (d.validate) return denyExcerpt(b, 'Cannot combine a checked fence edit with other edits');
  d.validate = validate;
  d.published = undefined;
  if (d.move || c.sharedHistory) return denyExcerpt(b, 'Cannot mix undo or redo with edits to a fence view');
  const out: EdAppliedOp[] = [];
  for (const [pos, del, ins] of ops) {
    const old = d.body, first = d.ops.length;
    const n = typeof del === 'string' ? del.length : del, { start, rope, projection } = old;
    const length = excerptLength(old);
    if (!Number.isSafeInteger(pos) || !Number.isSafeInteger(n) || n < 0 || pos < 0 || pos + n > length)
      return denyExcerpt(b, 'Edit would leave the fence body');
    checkRestriction(b, pos, pos + n);
    if (validate) checkProtectedText(b, pos, pos + n);
    if (!n && !ins) continue;
    const term = !d.terminator && ins ? (rope.charCodeAt(start - 2) === 13 ? '\r\n' : '\n') : '';
    const removed = projection ? stageProjectedSplice(c, d, pos, del, ins, term)
      : stageSourceSplice(c, d, start + pos, del, ins + term);
    if (term) {
      d.terminator = term;
      d.materialization = { op: d.ops.length - 1, open: d.bounds.open, terminator: term };
    }
    refreshExcerptDraft(c, d, first);
    if (excerptLength(d.body) !== length + ins.length - n)
      return denyExcerpt(b, `Edit cannot be represented in the fence's Markdown container. ${visitSource(b)}`);
    moveRestriction(b, pos, n, ins.length);
    const moved = shiftMarkers(b, pos, n, ins.length, undefined, undefined, true);
    const index = d.ops.length - 1, token = d.bounds.openToken, projections = d.projections ??= [];
    let delta = 0;
    if (index !== first) {
      // The first splice only adjusts hidden indentation; the code stays
      // put logically even for a before marker at its physical start.
      const [, del, ins] = d.ops[first], row = start + projection!.at(projection!.lineAt(pos)).source;
      delta = ins.length - del.length;
      projections[first] = { token, before: [row, row], after: [row + delta, row + delta] };
    }
    projections[index] = {
      token, before: [excerptPhysical(old, pos) + delta, excerptPhysical(old, pos + n) + delta],
      after: [excerptPhysical(d.body, pos), excerptPhysical(d.body, pos + ins.length)],
    };
    if (moved) {
      const lost: EcExcerptMarkers = new WeakMap();
      for (const [m, p, dead, q] of moved)
        lost.set(m, [excerptPhysical(old, p) + delta, dead, excerptPhysical(d.body, q), m instanceof Marker ? m.binding : undefined]);
      (d.markerMoves ??= new Map()).set(index, lost);
    }
    shiftExcerptStarts(b, pos, n, ins.length);
    invalidateExcerptSyntax(b);
    out.push([pos, removed, ins]);
  }
  return out;
}
// The mapping operates on private text, but commands also stage point, marks,
// properties and narrowing on the display. A pin and the source hooks must
// inspect the actual published document, not that prospective result.
let validatingMapped: EdBuffer | null = null;
// Ordinary editing commands may place point after the primitive returns;
// document requests instead keep the complete request-time selection pinned.
type MappedCommandPlacement = { finish?: () => void };
function stageCheckedMapped(c: EcExcerptCommand | EcListCommand, validate: () => void, placement: MappedCommandPlacement | undefined,
    stage: (guard: () => void) => EdAppliedOp[]) {
  const { view: b, source } = c;
  checkReplayWrite(b);
  if (!placement && (inChangeHook || globalThis.EdCursors?.replaying()))
    signal('user-error', 'A mapped document edit requires its own local editing context');
  const selection = (pinCaret = true) => {
    const { pt, mark, markActive, visual, evilState, restriction: q } = b, s = q?.s, e = q?.e;
    return () => {
      if (pinCaret && (b.pt !== pt || b.mark !== mark || b.markActive !== markActive || b.visual !== visual || b.evilState !== evilState) ||
          b.restriction !== q || q?.s !== s || q?.e !== e)
        signal('user-error', 'Edit cancelled: the caret or restriction changed, or the selection changed');
    };
  };
  const { pt, mark, markActive, visual, evilState } = b, original = selection();
  const { restriction: access, mode, file } = source, low = access?.s, high = access?.e;
  const check = () => {
    if (!c.window || E.current !== b) signal('user-error', 'The mapped edit is no longer the active editing target');
    if ('occ' in c) checkedList(c); else checkedExcerpt(c);
    if (source.restriction !== access || access?.s !== low || access?.e !== high || source.mode !== mode || source.file !== file)
      signal('user-error', 'The mapped edit source or restriction changed');
    if (inlineRunning?.view === b) checkInlineTarget(inlineRunning);
  };
  check(); prepareChecked(validate);
  const logical: EdAppliedOp[] = stage(() => {
    staged(); check();
    const d = c.draft!;
    const resume = excerptCoordinateBackup({ view: b, pt: b.pt, mark: b.mark, active: b.markActive, visual: b.visual });
    const stagedEvil = b.evilState;
    let bindings: DraftMarkerBindings | undefined;
    if (d.markerBindings?.size) {
      bindings = new Map();
      for (const m of d.markerBindings.keys())
        bindings.set(m, { buffer: m.buffer, pos: m.pos, dead: m.dead, binding: m.binding, ver: m.buffer?.ver });
      restoreDraftMarkers(b, d.markerBindings);
    }
    c.draft = undefined;
    d.rollback();
    // The command can move to its target before asking for the checked edit.
    b.pt = pt; b.mark = mark; b.markActive = markActive; b.visual = visual; b.evilState = evilState;
    const outside = excerptCallbackOutsideCommand, prior = validatingMapped;
    const validatePublished = () => {
      const ranges = () => {
        if (planHitsReadOnlyText(b, logical) || planHitsReadOnlyText(source, d.ops)) signal('text-read-only', 'Text is read-only');
      };
      original(); check(); ranges();
      let first = source.rope.length, last = 0, delta = 0;
      for (const [pos, del, ins] of d.ops) {
        first = Math.min(first, pos); last = Math.max(last, pos + del.length - delta);
        delta += ins.length - del.length;
        hooks.checkEdit?.(source, pos, del.length, ins);
      }
      if (d.ops.length && !inChangeHook && (!placement || !E.inhibitModHooks))
        runChangeHook(source, 'before-change-functions', [first + 1, last + 1], true);
      original(); check(); ranges(); validate();
      original(); check(); ranges();
    };
    validatingMapped = b; excerptCallbackOutsideCommand = true;
    try {
      const validation = prepareChecked(validatePublished);
      if (!source.shared) c.validation = validation;
    } finally { validatingMapped = prior; excerptCallbackOutsideCommand = outside; }
    // Only successful validation resumes the proposed coordinates.
    if (bindings) restoreDraftMarkers(b, bindings);
    resume(); b.evilState = stagedEvil;
    if ('occ' in c) c.draft = d as EcListDraft; else c.draft = d as EcExcerptDraft;
  });
  placement?.finish?.();
  const staged = selection(!placement);
}

// A batch computed against published text cannot consume an earlier private
// draft. Recheck its external authority after synchronous edit hooks, just
// before publishing. The mapping, rollback and undo are the ordinary ones.
function applyCheckedExcerptOps(b: EdBuffer, ops: EdEditOp[], validate: () => void, placement?: MappedCommandPlacement) {
  if (!b.excerpt || E.editOrigin !== 'local') return signal('user-error', 'Expected a local fence editing command');
  withExcerptCommand(b, c => {
    if (c.draft) denyExcerpt(b, 'A checked edit requires an unchanged fence body');
    stageCheckedMapped(c, validate, placement, guard => stageExcerptOps(c, ops, guard));
  });
}
function parseExcerptDraft(c: EcExcerptCommand, d: EcExcerptDraft) {
  checkExcerptLocation(c);
  const next = hooks.fenceDraftBody?.(c.source, d.bounds, d.body.rope, d.close, changedRows(d.body.rope, textChanges(d.ops)));
  if (!next || next.lang !== d.bounds.lang || next.prefix !== d.bounds.prefix ||
      next.open !== d.bounds.open || next.close !== d.close || next.start !== d.bounds.start)
    return denyExcerpt(c.view, `Edit would change the fence delimiters. ${visitSource(c.view)}`);
  return next;
}
function withExcerptCommand<T>(b: EdBuffer, f: (c: EcExcerptCommand) => T): T {
  if (inlineFacades.has(b) && inlineRunning?.view !== b)
    return denyExcerpt(b, 'This private fence context has no active command');
  const active = excerptCommands.get(b);
  if (timerActive || excerptCallbackOutsideCommand || active?.committing || active?.sealed)
    return signal('user-error', 'Fence edits require their own local command');
  if (active ? E.current !== b : E.running > 0)
    return denyExcerpt(b, 'Fence edits require their own local command');
  if (active) {
    active.attempted = true;
    try { return f(active); }
    catch (e) { active.failed = true; throw e; }
  }
  const c = openExcerptCommand(b);
  if (!c) return denyExcerpt(b, EXCERPT_OWNER_GONE);
  try { const result = f(c); finishExcerptCommand(c); return result; }
  finally { discardExcerptDraft(c); excerptCommands.delete(b); }
}

// A raw-list command holds one occurrence, not permission to write through the
// concatenation. Its private reader substitutes that slice until publication.
type EcListCommand = Omit<EcExcerptCommand, 'draft'> & {
  occ: EdListOccurrence; draft?: EcListDraft; sourceRestriction: EdBuffer['restriction']; viewRestriction: EdBuffer['restriction']; publishedVer?: number;
  markerProjection?: EcListMarkerProjection;
};
type EcListDraft = {
  rope: EdRopeWindow; reader: EdTextReader; ops: EdAppliedOp[]; units: number; rollback: (keep?: DraftMarkerBindings) => void;
  markerBindings?: DraftMarkerBindings;
  validate?: () => void; published?: () => void; move?: LocalListHistoryMove;
};
const listCommands = new WeakMap<EdBuffer, EcListCommand>();
const listAffinity = new WeakMap<EdWindow, { view: EdBuffer; id: number; gen: number }>();
// Explicit bindings in the draft must not be replayed as if they were old
// display coordinates. On abort restore the binding before restoring offsets.
type DraftMarkerBindings = Map<Marker, { buffer: EdBuffer | null; pos: number | null; dead?: boolean; binding: number; ver?: number } | null>;
type EcListMarkerProjection = { bindings: DraftMarkerBindings; end: number };
function markerDraft(b: EdBuffer | null) {
  return b?.excerptList ? readableListDraft(b) : b?.excerpt ? readableExcerptDraft(b) : undefined;
}
function trackDraftMarker(m: Marker, target: EdBuffer | null) {
  const b = m.buffer;
  const d = markerDraft(b) ?? markerDraft(target);
  if (!d) return;
  const bindings = d.markerBindings ??= new Map();
  if (!bindings.has(m)) bindings.set(m, { buffer: b, pos: m.pos, dead: m.dead, binding: m.binding, ver: b?.ver });
}
function restoreDraftMarkers(view: EdBuffer, bindings: DraftMarkerBindings) {
  for (const [m, before] of bindings) {
    const b = before?.buffer;
    if (before && b && (b === view || b.ver === before.ver && E.buffers.includes(b))) {
      if (m.buffer && m.buffer !== b) m.buffer.markers.delete(m);
      m.buffer = b; m.pos = before.pos; m.dead = before.dead; m.binding = before.binding;
      b.markers.add(m);
    } else {
      m.release();
      if (before) { m.dead = before.dead; m.binding = before.binding; }
    }
  }
}
function projectListMarkers(c: EcListCommand, projection: EcListMarkerProjection, edits: readonly EdExcerptListEdit[]) {
  const { occ, view } = c;
  const next = view.excerptList!.occurrence(occ.id), baseDelta = next ? next.base - occ.base : 0;
  for (const m of projection.bindings.keys()) {
    let p = m.pos;
    if (m.buffer !== view || p === null || !view.markers.has(m)) continue;
    if (p >= occ.base && p <= projection.end) p += baseDelta;
    else for (const [at, del, ins, id] of edits) {
      if (id === occ.id) continue; // This slice already has its draft width.
      if (p >= at && p < at + del) m.dead = true;
      p = globalThis.EdOT.shiftMarker(p, m.type, at, del, ins);
    }
    m.pos = p;
  }
}
function rememberListOccurrence(b: EdBuffer, id: number) {
  const w = selWin();
  if (w?.buffer === b) listAffinity.set(w, { view: b, id, gen: selectionGeneration });
}
function listOccurrence(b: EdBuffer): EdListOccurrence | null {
  const map = b.excerptList, p = b.pt, q = b.restriction;
  if (!map || q && (p < q.s || p > q.e)) return null;
  const d = readableListDraft(b);
  if (d) return listCommands.get(b)!.occ;
  const w = selWin(), remembered = w && listAffinity.get(w);
  if (remembered?.view === b && remembered.gen === selectionGeneration) {
    const o = map.occurrence(remembered.id);
    if (o && p >= o.base + o.lo - o.start && p <= o.base + o.hi - o.start &&
        (!q || o.start === o.end || (p !== q.e || p > o.base) && (p !== q.s || p < o.base + o.end - o.start)) && excerptGap(b.rope, p)) return o;
  }
  return map.occurrenceAt(p, q && p === q.e ? 'left' : undefined);
}
function focusListSide(b: EdBuffer, side: 'left' | 'right') {
  const map = b.excerptList, p = b.pt;
  const o = map?.emptyOccurrenceAt(p, side) ?? map?.occurrenceAt(p, side);
  if (!o || b.restriction && o.start !== o.end && (side === 'left' ? p <= b.restriction.s : p >= b.restriction.e))
    return denyList(b, 'No accessible occurrence on that side');
  rememberListOccurrence(b, o.id);
  message(`Editing ${o.source.name}`);
}
function captureListWindow(b: EdBuffer) {
  const win = selWin(), frame = E.frame, gen = selectionGeneration, list = b.excerptList;
  return () => win?.buffer === b && win === selWin() && frame === E.frame &&
    gen === selectionGeneration && b.excerptList === list;
}
function listLease(b: EdBuffer, exactPoint: boolean) {
  const o = listOccurrence(b), id = o?.id, rev = o?.source.ver, p = b.pt, ver = b.ver;
  const currentWindow = captureListWindow(b);
  return (current = E.current) => {
    if (!currentWindow() || current !== b && listLanguageDisplay(current) !== b ||
        b.ver !== ver || exactPoint && b.pt !== p) return false;
    const now = listOccurrence(b);
    return now?.id === id && now?.source.ver === rev;
  };
}
function captureListTarget(b: EdBuffer, exactPoint = true) { return b.excerptList && listOccurrence(b) ? listLease(b, exactPoint) : null; }
function openListCommand(b: EdBuffer, name: SchemeValue = false) {
  const occ = listOccurrence(b);
  if (!occ) return undefined;
  const source = occ.source;
  const c: EcListCommand = { view: b, occ, source, ver: source.ver, rope: source.rope, sourceRestriction: source.restriction,
    guard: source.shared ? hooks.guardShared?.(source) ?? null : undefined,
    viewVer: b.ver, viewRestriction: b.restriction, window: selWin(), frame: E.frame, generation: selectionGeneration, pt: b.pt,
    mark: b.mark, active: b.markActive, visual: b.visual, evilState: b.evilState, name };
  listCommands.set(b, c);
  return c;
}
function readableListDraft(b: EdBuffer) {
  if (rendering || timerActive || excerptCallbackOutsideCommand || E.current !== b) return;
  const c = listCommands.get(b);
  if (c?.draft && b.excerptList?.tangle && (c.source.ver !== c.ver || c.source.rope !== c.rope || c.source.restriction)) return;
  return c?.draft;
}
function denyList(b: EdBuffer, why: string): never {
  const c = listCommands.get(b);
  if (c) c.failed = true;
  return refuse(c ? `${c.source.name}: ${why}${c.draft?.move ? ' Visit the source to use its history.' : ''}` : why);
}
function checkedList(c: EcListCommand) {
  const { view: b, source, occ } = c, o = b.excerptList!.occurrence(occ.id);
  if (!o || c.failed || E.current !== b || !c.window || c.window !== selWin() || c.window.buffer !== b ||
      E.frame !== c.frame || selectionGeneration !== c.generation || source !== o.source || source.ver !== c.ver ||
      source.rope !== c.rope || source.restriction !== c.sourceRestriction || b.restriction !== c.viewRestriction || b.ver !== c.viewVer ||
      o.start !== occ.start || o.end !== occ.end || o.base !== occ.base || o.lo !== occ.lo || o.hi !== occ.hi)
    return denyList(b, 'Excerpt command cancelled: its occurrence, source or window changed');
  checkSharedPin(c);
  if (source.readOnly || b.readOnly || source.fileFormat?.binary) return denyList(b, 'Excerpt or source is read-only');
}
function beginListDraft(c: EcListCommand, checkedCursors = false): EcListDraft {
  checkedList(c);
  const { view, occ } = c;
  if (!checkedCursors && (globalThis.EdCursors?.count(c.window!) ?? 1) > 1)
    return denyList(view, 'Excerpt editing requires one active caret');
  const rope = c.rope.stage(occ.start, occ.end);
  return c.draft = { rope, reader: view.excerptList!.draftReader(occ, rope.local), ops: [], units: 0, rollback: excerptCoordinateBackup(c) };
}
// A staged raw slice has no hidden neighbours. Check the source gap too
// when either outside unit participates in a two-unit character or CRLF.
function rawEndpointOK(c: EcListCommand, d: EcListDraft, p: number) {
  const { start, end } = c.occ, right = start + d.rope.local.length;
  if (p !== start && p !== right) return true;
  const leftUnit = p === start ? c.rope.charCodeAt(start - 1) : d.rope.charCodeAt(p - 1);
  const rightUnit = p === right ? c.rope.charCodeAt(end) : d.rope.charCodeAt(p);
  return safeJoin(leftUnit, rightUnit);
}
function stageListOps(c: EcListCommand, ops: EdEditOp[], validate?: () => void, history?: readonly EdLogEntry[]) {
  checkedList(c);
  const d = c.draft ?? beginListDraft(c), { view, occ } = c;
  if (c.sharedHistory || d.move && !history || d.validate || validate && d.ops.length) return denyList(view, 'Cannot mix checked edits, undo or redo with other edits');
  d.validate = validate; d.published = undefined;
  const applied: EdAppliedOp[] = [];
  const anchors = history && view.excerptList!.anchors(occ.id);
  for (let i = 0; i < ops.length; i++) {
    const [pos, del, ins] = ops[i];
    const a = occ.start + pos - occ.base, n = typeof del === 'string' ? del.length : del;
    checkRestriction(view, pos, pos + n);
    if (validate) checkProtectedText(view, pos, pos + n);
    if (!excerptGap(d.reader, pos) || !excerptGap(d.reader, pos + n) || !rawEndpointOK(c, d, a) || !rawEndpointOK(c, d, a + n))
      return denyList(view, 'Edit crosses a CRLF or Unicode scalar boundary in the list');
    const limit = occ.hi + d.rope.length - c.rope.length;
    if (history) {
      const undo = d.move!.undo, right = occ.start + d.rope.local.length;
      const moved = replayMarkerMoves(history[undo ? history.length - i - 1 : i], undo);
      if (moved) for (const [m, p, , q] of moved) {
        // Raw staging assumes the old start stays and the end moves by
        // the splice delta. A recovered endpoint inside this splice would
        // hide restored bytes or leave the projected occurrence unprovable.
        if (m === anchors![0] && q === occ.start && p !== q ||
            m === anchors![1] && q === right && p !== q + ins.length - n)
          return denyList(view, 'History would recover text outside the accessible excerpt.');
      }
    }
    const gone = stageMappedSplice(d, d.rope, occ.lo, limit, a, del, ins, why => denyList(view, why));
    if (!gone && !ins) continue;
    if (!rawEndpointOK(c, d, a) || !rawEndpointOK(c, d, a + ins.length))
      return denyList(view, 'Edit joins across a source CRLF or Unicode scalar boundary');
    if (!excerptGap(d.reader, pos) || !excerptGap(d.reader, pos + ins.length)) return denyList(view, 'Edit joins across a list seam');
    moveRestriction(view, pos, n, ins.length);
    shiftMarkers(view, pos, n, ins.length);
    shiftExcerptStarts(view, pos, n, ins.length);
    applied.push([pos, gone, ins]);
  }
  return applied;
}
function discardListDraft(c: EcListCommand, keepMarkers = false) {
  takeValidation(c)?.rollback();
  const d = c.draft;
  if (!d) return;
  c.draft = undefined;
  if (!keepMarkers && d.markerBindings) restoreDraftMarkers(c.view, d.markerBindings);
  d.rollback(keepMarkers ? d.markerBindings : undefined);
  scheduleRender();
}
function withListCommand<T>(b: EdBuffer, f: (c: EcListCommand) => T): T {
  const active = listCommands.get(b);
  if (E.current !== b || timerActive || excerptCallbackOutsideCommand || active?.committing || active?.sealed || !active && E.running)
    return denyList(b, 'Edit requires a command started in this live occurrence');
  const c = active ?? openListCommand(b);
  if (!c) return denyList(b, 'No live excerpt at point: cannot edit a separator, header or unavailable text');
  c.attempted = true;
  try { const result = f(c); if (!active) finishListCommand(c); return result; }
  catch (e) { c.failed = true; throw e; }
  finally { if (!active) { discardListDraft(c); listCommands.delete(b); } }
}
// Replay on the display against a single occurrence and published revision.
// Each visit is private; only the merged plan can commit.
function openListCursorDraft(b: EdBuffer, initial: EdCursorPosition[]): EdListCursorDraft {
  const active = listCommands.get(b), c = active ?? (!E.running ? openListCommand(b) : undefined);
  let validated = false, visit: EcListDraft | undefined;
  const stage = (ops: EdEditOp[]) => {
    if (!c || timerActive || excerptCallbackOutsideCommand || c.committing || c.sealed)
      return denyList(b, 'Multiple-cursor editing requires a live excerpt at the primary point');
    c.attempted = true;
    checkedList(c);
    if (!validated) {
      if (c.draft) return denyList(b, 'Cannot replay cursors inside an existing excerpt edit');
      const { occ } = c, q = b.restriction, list = b.excerptList!;
      const lo = occ.base + occ.lo - occ.start, hi = occ.base + occ.hi - occ.start;
      const accessible = (p: number) => lo <= p && p <= hi && p === clampPoint(b, p) && excerptGap(b.rope, p);
      for (let i = 0; i < initial.length; i++) {
        const { pt, mark, markActive } = initial[i];
        if (!accessible(pt) || markActive && mark !== null && !accessible(mark) ||
            i && list.occurrenceAt(pt, q && pt === q.e ? 'left' : undefined)?.id !== occ.id)
          return denyList(b, 'All cursors and active marks must be in the same live occurrence');
      }
      validated = true;
    }
    visit ??= beginListDraft(c, true);
    try { return stageListOps(c, ops); }
    catch (e) { c.failed = true; throw e; }
  };
  const reset = () => {
    if (visit && c?.draft === visit) discardListDraft(c);
    visit = undefined;
  };
  return {
    check: () => { if (c?.failed && c.attempted) denyList(b, 'Excerpt command was not applied'); },
    changedMarkers: () => visit?.markerBindings?.keys() ?? [],
    edit: stage,
    reset,
    commit(edits, positions, finish) {
      stage(edits.map(({ pos, del, ins }): EdEditOp => [pos, del, ins]).reverse());
      const command = c!, d = visit!, { occ, source } = command, delta = d.rope.length - command.rope.length;
      const lo = occ.base + occ.lo - occ.start, hi = occ.base + occ.hi - occ.start + delta;
      const accessible = (p: number) => lo <= p && p <= hi && p === clampPoint(b, p) && excerptGap(d.reader, p);
      for (const { pt, mark, markActive } of positions) if (!accessible(pt) || markActive && mark !== null && !accessible(mark))
        return denyList(b, 'An edited cursor or selection would leave the active occurrence');
      const pt = positions[0].pt, end = occ.base + occ.end - occ.start + delta;
      const move = (offset: number) => finish(p => p < occ.base || p > end ? null : p + offset);
      b.pt = pt;
      d.published = () => move(b.pt - pt);
      if (source.shared && active && d.ops.length) { visit = undefined; return; } // The outer command awaits sequencing.
      finishListCommand(command);
      if (b.ver === command.viewVer && source.ver === command.ver) move(0);
    },
    close() {
      reset();
      if (!active && c) listCommands.delete(b);
    },
  };
}
function applyCheckedListOps(b: EdBuffer, ops: EdEditOp[], validate: () => void, placement?: MappedCommandPlacement) {
  if (!b.excerptList || E.editOrigin !== 'local') return denyList(b, 'Expected a local excerpt list command');
  withListCommand(b, c => stageCheckedMapped(c, validate, placement, guard => stageListOps(c, ops, guard)));
}
function checkListSave(b: EdBuffer) {
  if (listCommands.get(b)?.attempted) denyList(b, 'Cannot save an excerpt in the same command that edits it. Save separately.');
}

function checkRO(b: EdBuffer) {
  if (b.excerptList) {
    const c = listCommands.get(b);
    if (c) return checkedList(c);
    const o = listOccurrence(b);
    if (!o || b.readOnly || o.source.shared || o.source.readOnly || o.source.fileFormat?.binary)
      return denyList(b, o ? `${o.source.name}: read-only or shared source` : 'No writable live excerpt at point');
    return;
  }
  if (b.excerpt) {
    const source = b.excerpt.source;
    if (!source) denyExcerpt(b, EXCERPT_OWNER_GONE);
    const c = excerptCommands.get(b);
    if (c) checkSharedPin(c);
    else if (source.shared) denyExcerpt(b, `Shared fence edits require a selected command. ${visitSource(b)}`);
    if (b.readOnly || source.fileFormat?.binary) denyExcerpt(b, `The fence view or source is read-only. ${visitSource(b)}`);
    return;
  }
  if (b.fileFormat?.binary || b.readOnly && !E.inhibitRO && !(L.get('inhibit-read-only') && (L.get('inhibit-read-only') as SchemeParam).value))
    signal('buffer-read-only', b);
}
/* ---------- the edit log ----------
   Each change appends { v, pos, del, ins, len, o }: at POS, DEL was replaced by INS, leaving a text of
   LEN characters at version V; O is the edit's origin. Caches and the worker mirrors use this log;
   the undo tree owns its own references to recorded deltas. The log is cut to LOG_UNITS characters and LOG_EDITS
   edits, but not where a running command or an Insert session began (b.pin, b.pendingUndo): its undo step is made
   from the log. LOG_KEPT, with ENTRY_UNITS for each edit, is the most kept for one step. */
const LOG_UNITS = 4 * 1024 * 1024, LOG_EDITS = 4096, LOG_KEPT = 64 * 1024 * 1024, ENTRY_UNITS = 32;
const cursorUndoScope = new WeakMap<EdBuffer, EdSnap>();
const sideUndo = new Map<EdBuffer, { before: EdSnap; timer: boolean }>(); // beginSideEdit
function clearEditLog(b: EdBuffer) {
  b.log.length = 0;
  (b as Buffer)._logUnits = 0;
}
function logEdit(b: Buffer, pos: number, del: string, ins: string, silent = false, deferPending = false) {
  const log = b.log, entry: EdLogEntry = { v: ++b.ver, pos, del, ins, len: b.rope.length, o: E.editOrigin };
  if (!deferPending) globalThis.EdExcerptLists?.pending(b);
  const units = del.length + ins.length;
  let kept = undoFloor(b);
  const large = () => b._logUnits + units + (log.length + 1) * ENTRY_UNITS > LOG_KEPT;
  if (large()) {
    checkedTransaction?.sources.get(b)?.preserveLog();
    let k = 0;
    while (k < log.length && log[k].v <= kept) { const e = log[k++]; b._logUnits -= e.del.length + e.ins.length; }
    log.splice(0, k);
    if (large()) kept = Infinity;
  }
  const total = b._logUnits + units;
  if (units > LOG_UNITS && kept >= entry.v) clearEditLog(b);
  else {
    log.push(entry);
    b._logUnits = total;
    if ((total > LOG_UNITS || log.length > LOG_EDITS) && log[0].v <= kept) {
      checkedTransaction?.sources.get(b)?.preserveLog();
      // Keep a contiguous suffix; caches with an older revision already rebuild on a log gap.
      const target = Math.max(units, LOG_UNITS * 3 / 4), count = log.length - LOG_EDITS * 3 / 4;
      let k = 0;
      while (k < log.length - 1 && log[k].v <= kept && (k < count && log.length > LOG_EDITS || b._logUnits > target)) {
        const e = log[k++]; b._logUnits -= e.del.length + e.ins.length;
      }
      log.splice(0, k);
    } else if (!silent && log.length > 512 && (log.length & 127) === 0) trimLog(b);
  }
  // Owner offsets describe exactly one version of the text. Mode folds still follow the edit.
  moveRestriction(b, pos, del.length, ins.length);
  if (b._ownerFolds) {
    publishClosedFolds(b, b.folds === b._ownerFolds ? [] : b.folds?.filter(f => !f.owner) ?? []);
    b._ownerFolds = undefined;
  }
  if (!silent) hooks.edited?.(b, entry);
  return entry;
}
/* The version from which the log is needed to undo what is being done now. */
function undoFloor(b: EdBuffer) {
  return Math.max((b as Buffer)._history?.ver ?? -1, Math.min(b.pin, b.pendingUndo?.ver ?? Infinity, sideUndo.get(b)?.before.ver ?? Infinity));
}
function moveRestriction(b: EdBuffer, pos: number, del: number, ins: number) {
  const q = b.restriction;
  if (!q) return;
  const end = pos + del, d = ins - del;
  q.s = q.s <= pos ? q.s : q.s >= end ? q.s + d : pos;
  q.e = q.e < pos ? q.e : q.e >= end ? q.e + d : pos + ins;
}
function trimLog(b: Buffer) {
  let min = Math.min(b.ver, undoFloor(b));
  if (b._lv! >= 0 && b._lv! < min && b.ver - b._lv! < 4096) min = b._lv!;
  if (hooks.logFloor) min = Math.min(min, hooks.logFloor(b));
  const log = b.log;
  let k = 0;
  while (k < log.length && log[k].v <= min) {
    const e = log[k++]; b._logUnits -= e.del.length + e.ins.length;
  }
  if (k) log.splice(0, k);
}
/* Low-level change: no read-only check, no marker adjustment and no change hooks. Returns the removed text. */
function ropeEdit(b: EdBuffer, pos: number, n: number, ins: string) {
  const removed = b.rope.splice(pos, n, ins);
  if (removed || ins) logEdit(b as Buffer, pos, removed, ins);
  return removed;
}
/* Text properties are disjoint runs per key, ordered by start and end. The first run
   whose end exceeds P is also the insertion point for a new run at P. */
function firstSpan(spans: EdTextSpan[], p: number) {
  let lo = 0, hi = spans.length;
  while (lo < hi) { const mid = Math.floor((lo + hi) / 2); if (spans[mid].e <= p) lo = mid + 1; else hi = mid; }
  return lo;
}
function spanAt(spans: EdTextSpan[] | undefined, p: number) {
  if (!spans?.length) return;
  const span = spans[firstSpan(spans, p)];
  return span && span.s <= p ? span : undefined;
}
function checkWritableText(b: EdBuffer, s: number, e: number) {
  const runs = b.textProperties?.get('read-only');
  if (!runs || E.editOrigin !== 'local' || E.inhibitRO || (L.get('inhibit-read-only') as SchemeParam | undefined)?.value) return;
  if (readOnlyRange(runs, s, e)) signal('text-read-only', 'Text is read-only');
}
function readOnlyRange(runs: EdTextSpan[], s: number, e: number) {
  for (let i = firstSpan(runs, s); i < runs.length && runs[i].s < e; i++)
    if (truthy(runs[i].value)) return true;
  return false;
}
function checkProtectedText(b: EdBuffer, from: number, to: number) {
  const runs = b.textProperties?.get('read-only');
  if (runs && readOnlyRange(runs, from, to)) signal('text-read-only', 'Text is read-only');
}
// Original, untrimmed range. Never consult inhibit-read-only for a document
// plan. Include any invisible physical prefix between the two mapped gaps.
function checkDocumentRange(b: EdBuffer, from: number, to: number) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || from > to || to > b.rope.length ||
      !excerptGap(b.rope, from) || !excerptGap(b.rope, to))
    signal('user-error', 'Invalid document range or CRLF/Unicode boundary');
  checkRestriction(b, from, to);
  checkProtectedText(b, from, to);
  if (b.excerpt) {
    const r = activeExcerpt(b)?.range;
    if (!r || !b.excerpt.source) return denyExcerpt(b, 'The fence is no longer fully accessible');
    checkDocumentRange(b.excerpt.source, excerptPhysical(r, from), excerptPhysical(r, to));
  } else if (b.excerptList) {
    const occ = listOccurrence(b);
    if (!occ) return denyList(b, 'No writable live excerpt at point');
    from += occ.start - occ.base; to += occ.start - occ.base;
    if (from < occ.lo || to > occ.hi) return denyList(b, 'Edit would leave the accessible excerpt range');
    checkDocumentRange(occ.source, from, to);
  }
}
/* A remote source plan uses sequential coordinates. Check the real properties, not the
   current origin's inhibit flags. An allowed insertion at either edge stays outside. */
function planHitsReadOnlyText(b: EdBuffer, ops: readonly EdAppliedOp[]) {
  const original = b.textProperties?.get('read-only');
  if (!original?.length) return false;
  if (ops.every(([p, del], i) => !i || p + del.length <= ops[i - 1][0]))
    return ops.some(([p, del, ins]) => !!(del || ins) && readOnlyRange(original, p, p + del.length));
  let runs = original;
  for (let i = 0; i < ops.length; i++) {
    const [pos, del, ins] = ops[i];
    if (!del && !ins) continue;
    if (readOnlyRange(runs, pos, pos + del.length)) return true;
    if (i + 1 < ops.length && del.length !== ins.length) {
      if (runs === original) runs = original.map(r => ({ ...r }));
      shiftTextSpans(runs, pos, del.length, ins.length);
    }
  }
  return false;
}
function getTextProperty(b: EdBuffer, p: number, name: string): SchemeValue {
  const run = spanAt(b.textProperties?.get(name), p) ?? (name === 'face' ? spanAt(b.serverFaces, p) : undefined);
  if (!run && b.excerpt) {
    const body = readableExcerptDraft(b)?.body ?? activeExcerpt(b)?.range;
    if (body && p >= 0 && p < excerptLength(body)) {
      const at = excerptSourcePoint(b, p);
      if (at !== null) return getTextProperty(b.excerpt.source!, at, name);
    }
  }
  if (!run && b.excerptList) {
    let value: SchemeValue = false;
    // This reads the UTF-16 character, not a cursor gap (which may split CRLF or a surrogate pair).
    b.excerptList.spans(p, p + 1, (source, at) => { if (source) value = getTextProperty(source, at, name); });
    return value;
  }
  return run ? run.value : false;
}
function validTextFace(name: string) {
  return /^[a-z][a-z0-9-]*$/.test(name) && Object.hasOwn(globalThis.Ed.display.FACES, name);
}
function setTextProperty(b: EdBuffer, s: number, e: number, name: string, value: SchemeValue, remove: boolean) {
  checkReplayWrite(b);
  if (s === e) return false;
  checkedTransaction?.coordinates(b);
  // A concurrent property edit addresses the published display. Retire a
  // pending checked projection first; it cannot later overwrite that table
  // with an older snapshot. A command in draft coordinates must start over.
  const c = b.excerpt ? excerptCommands.get(b) : b.excerptList ? listCommands.get(b) : undefined;
  if (c?.draft?.validate) {
    const staged = markerDraft(b);
    c.failed = true;
    if (staged) signal('user-error', 'Cannot mix display property changes with a checked mapped edit');
    if ('occ' in c) discardListDraft(c); else discardExcerptDraft(c);
  }
  let spans = b.textProperties?.get(name);
  if (!spans) {
    if (remove) return false;
    (b.textProperties ??= new Map()).set(name, spans = []);
  }
  let at = firstSpan(spans, s), end = at;
  while (end < spans.length && spans[end].s < e) end++;
  if (at === end && remove) return false;
  const first = spans[at], last = spans[end - 1];
  if (!remove && first && first.s <= s && first.e >= e && first.value === value) return false;
  const replacement: EdTextSpan[] = [];
  if (at < end && first.s < s) replacement.push({ s: first.s, e: s, value: first.value });
  if (!remove) {
    // Coalesce equal neighbours without rebuilding the rest of the table.
    if (at && spans[at - 1].e === s && spans[at - 1].value === value) s = spans[--at].s;
    else if (replacement.length && first.value === value) s = replacement.pop()!.s;
    if (end < spans.length && spans[end].s === e && spans[end].value === value) e = spans[end++].e;
    else if (last && last.e > e && last.value === value) e = last.e;
    replacement.push({ s, e, value });
  }
  if (last && last.e > e) replacement.push({ s: e, e: last.e, value: last.value });
  // Keep the face projection within one buffer-meta message even with the longest
  // built-in face names and offsets. Arbitrary Scheme data isn't transported.
  if (name === 'face' && spans.length - (end - at) + replacement.length > 32768)
    signal('args-out-of-range', 'Too many text face ranges (32768 per buffer)');
  spans.splice(at, end - at, ...replacement);
  if (validatingMapped === b) failedTextWrite(b); // The staged display property offsets no longer describe the published table.
  if (!spans.length) { b.textProperties!.delete(name); if (!b.textProperties!.size) b.textProperties = undefined; }
  if (name === 'motion') { b.textFaceTick = (b.textFaceTick ?? 0) + 1; scheduleRender(); }
  if (name === 'face') {
    b.textFaceTick = (b.textFaceTick ?? 0) + 1;
    if (checkedTransaction) checkedTransaction.effects.push(() => hooks.textFacesChanged?.(b));
    else hooks.textFacesChanged?.(b);
    scheduleRender();
  }
  return true;
}
/* Use the editor's after/before marker rules at the two ends: inserted text at
   either boundary is outside; deleting all the covered text drops its property. */
function shiftTextSpans(spans: EdTextSpan[], pos: number, del: number, ins: number) {
  const start = firstSpan(spans, pos), limit = pos + del, delta = ins - del;
  let out = start;
  for (let i = start; i < spans.length; i++) {
    const r = spans[i];
    if (r.s > limit) {
      if (!delta && out === i) return;
      r.s += delta; r.e += delta;
    } else {
      r.s = globalThis.EdOT.shiftMarker(r.s, 'after', pos, del, ins);
      r.e = globalThis.EdOT.shiftMarker(r.e, 'before', pos, del, ins);
      if (r.s >= r.e) continue;
    }
    spans[out++] = r;
  }
  spans.length = out;
}
function shiftTextProperties(b: EdBuffer, pos: number, del: number, ins: number) {
  if (b.textProperties) {
    for (const [name, spans] of b.textProperties) {
      shiftTextSpans(spans, pos, del, ins);
      if (!spans.length) b.textProperties.delete(name);
    }
    if (!b.textProperties.size) b.textProperties = undefined;
  }
}

/* As in Emacs, text that undo or redo puts back has the properties it had when it was deleted. They are kept by the edit
   that deleted it: its own text when it was made or made again, the text it had put in when it was undone. */
type TextProperties = [name: string, runs: EdTextSpan[]][];
const madeDeleted = new WeakMap<EdLogEntry, TextProperties>(), undoneDeleted = new WeakMap<EdLogEntry, TextProperties>();
function keepProperties(b: EdBuffer, entry: EdLogEntry, undo: boolean) {
  const kept = undo ? undoneDeleted : madeDeleted, properties: TextProperties = [];
  const pos = entry.pos, end = pos + (undo ? entry.ins : entry.del).length;
  if (pos < end) for (const [name, spans] of b.textProperties ?? []) {
    const runs: EdTextSpan[] = [];
    for (let i = firstSpan(spans, pos); i < spans.length && spans[i].s < end; i++)
      runs.push({ s: Math.max(spans[i].s, pos) - pos, e: Math.min(spans[i].e, end) - pos, value: spans[i].value });
    if (runs.length) properties.push([name, runs]);
  }
  if (properties.length) kept.set(entry, properties); else kept.delete(entry);
}
const hadProperties = (entry: EdLogEntry) => madeDeleted.has(entry);
function hadSameProperties(one: EdLogEntry, other: EdLogEntry) {
  const a = madeDeleted.get(one) ?? [], b = madeDeleted.get(other) ?? [];
  return a.length === b.length && a.every(([name, runs], i) => name === b[i][0] && runs.length === b[i][1].length && runs.every((r, j) => {
    const o = b[i][1][j]; return r.s === o.s && r.e === o.e && L.equal(r.value, o.value);
  }));
}
/* After OPS, the edits of an undo or redo, were made in order. FROM gives the edit that deleted the text of the Ith. */
function giveBackProperties(b: EdBuffer, ops: EdAppliedOp[], from: (i: number) => LocalMove | null | undefined) {
  ops.forEach(([pos], i) => {
    const move = from(i);
    for (const [name, runs] of move && (move.undo ? madeDeleted : undoneDeleted).get(move.entry) || []) {
      const spans = runs.map(r => ({ s: r.s + pos, e: r.e + pos, value: r.value }));
      for (const [pos, del, ins] of ops.slice(i + 1)) shiftTextSpans(spans, pos, del.length, ins.length);
      for (const r of spans) setTextProperty(b, r.s, r.e, name, r.value, false);
    }
  });
}

/* The one marker-shift routine (R6.11, R6.12), for a change at POS of DEL characters into INS:
   - markers after the changed text, and at its end when text was deleted, move by INS - DEL;
   - a marker at POS, or inside the deleted text, goes to POS (before) or POS + INS (after);
   - point and the points of the other windows on the buffer are after markers.
   A marker whose character was deleted is flagged dead (the :g and :normal line markers skip it).
   Markers a deletion moved are remembered by ENTRY, the log entry, so undo puts them back. */
function shiftMarkers(b: EdBuffer, pos: number, del: number, ins: number, entry?: EdLogEntry | null, movedMap = markersMoved, excerpt = false, keep?: DraftMarkerBindings) {
  if (b.textProperties) shiftTextProperties(b, pos, del, ins);
  const e = pos + del, d = ins - del;
  const after = (p: number) => (p < pos ? p : p > e || (del && p === e) ? p + d : pos + ins);
  b.pt = after(b.pt);
  const sw = selWin();
  for (const w of allWindows()) if (w.buffer === b && w !== sw) w.pt = after(w.pt);
  if (!b.markers.size) return;
  let moved: EcMoved | null = null;
  for (const m of b.markers) {
    const p = m.pos;
    if (p === null || p < pos || keep?.has(m as Marker)) continue;
    if (p > e || (del && p === e)) {
      if (p === e && del) (moved || (moved = [])).push([m, p, !!m.dead, p + d]);
      m.pos = p + d; continue;
    }
    const q = (m as EdMarker).type === 'after' ? pos + ins : pos;
    if (del) { if (p > pos || excerpt) (moved || (moved = [])).push([m, p, !!m.dead, q]); m.dead = true; }
    m.pos = q;
  }
  if (entry) { if (moved) movedMap.set(entry, moved); else movedMap.delete(entry); }
  return moved;
}
/* Markers a deletion moved, by log entry: [marker, old position, old dead flag, new position]. */
const markersMoved = new WeakMap<EdLogEntry, EcMoved>();
const inverseMarkersMoved = new WeakMap<EdLogEntry, EcMoved>();
function replayMarkerMoves(entry: EdLogEntry, undo: boolean) {
  return (undo ? markersMoved : inverseMarkersMoved).get(entry);
}
/* Restore positions moved by the opposite direction when nothing has moved them since. */
function replayMarkers(b: EdBuffer, entry: EdLogEntry, undo: boolean) {
  const moved = replayMarkerMoves(entry, undo);
  const back = moved ? moved.filter(([m, , , q]) => b.markers.has(m) && m.pos === q) : null;
  keepProperties(b, entry, undo);
  shiftMarkers(b, entry.pos, (undo ? entry.ins : entry.del).length, (undo ? entry.del : entry.ins).length,
    entry, undo ? inverseMarkersMoved : markersMoved);
  if (back) for (const [m, p, dead] of back) { m.pos = p; m.dead = dead; }
}

/* ---------- change hooks (R4.22, R4.23) ----------
   before-change-functions get (beg end) of the text about to change, after-change-functions get
   (beg end old-len) of the new text, 1-based, with the changed buffer current. They do not run for
   the changes they make themselves (inhibit-modification-hooks is #t inside them). A function that
   signals is reported and removed from the hook, as Emacs does. (edit-origin) says who made the change. */
E.editOrigin = 'local';
let inChangeHook = false;
function changeHooks() {
  if (inChangeHook || E.inhibitModHooks) return false;
  const bf = L.get('before-change-functions'), af = L.get('after-change-functions');
  return (bf && bf !== NIL) || (af && af !== NIL) ? true : false;
}
function runChangeHook(b: EdBuffer, name: string, args: SchemeValue[], checked = false) {
  const save = E.current, saved = bufferLive(save), live = bufferLive(b);
  inChangeHook = true; E.current = b;
  try {
    if (checked) {
      for (const fn of L.hookFns(name)) if (L.hooking.invoke(fn, args) instanceof Promise)
        signal('user-error', 'A checked change hook must be synchronous');
    } else runHookSafely(name, args, () => live && !bufferLive(b));
  }
  finally { inChangeHook = false; E.current = saved && !bufferLive(save) ? E.mini ? E.minibuf : E.win! : save; }
  if (live && name === 'before-change-functions') checkHookLeft(b);
}
function checkHookLeft(b: EdBuffer) { if (!bufferLive(b)) signal('user-error', `A change hook killed the buffer ${b.name}`); }
/* Run the hook NAME with ARGS; a function that signals is reported and taken off the hook, both its
   buffer-local and its default value, so one broken function cannot break every later edit. The rest do not run
   once ENDED says so. */
function runHookSafely(name: string, args?: SchemeValue[], ended?: () => boolean) {
  for (const f of L.hookFns(name)) {
    if (ended?.()) return;
    try { L.hooking.invoke(f, args); }
    catch (e) {
      if (L.isQuit(e)) throw e;
      removeHookEverywhere(name, f);
      message(`Error in ${name} (${(f as SchemeProcedure).procName || pr(f, true)}): ${errorText(e)}; removed it from the hook`);
    }
  }
}
function removeHookEverywhere(name: string, f: SchemeValue) {
  const drop = (v: SchemeValue) => (v && v !== NIL && typeof v !== 'function' ? listOf(arr(v).filter(x => x !== f)) : v === f ? NIL : v);
  const ent = localized.get(name);
  if (ent) { ent.def = drop(ent.def); for (const b of E.buffers) if (b.locals && b.locals.has(name)) b.locals.set(name, drop(b.locals.get(name))); }
  else L.set(name, drop(L.get(name)));
}

/* ---------- buffer-local variables (R4.26) ----------
   A variable made local in some buffer gets an accessor on its global box: reads and writes go to the
   current buffer's own value when it has one, else to the default value. An automatically local
   variable (defvar-local, make-variable-buffer-local) gets a local value whenever it is set.
   Buffer-locals live with the buffer in each runtime; (put 'var 'shared-local #t) marks the ones that
   travel with the buffer's meta once frames share buffers (E3). */
const localized = new Map<string, EdLocalized>();
function localize(name: string) {
  let ent = localized.get(name);
  if (ent) return ent;
  const box = L.S.gbox(name), d = Object.getOwnPropertyDescriptor(box, 'value');
  if (d && d.get) signal('error', `${name} is computed from editor state and cannot be buffer-local`);
  ent = { def: box.value, auto: false };
  L.S.defineBindingValue(box, {
    get() { const l = E.current && E.current.locals; return l && l.has(name) ? l.get(name) : ent.def; },
    set(v) {
      const b = E.current;
      if (b && ((b.locals && b.locals.has(name)) || (ent.auto && v !== undefined))) storeLocal(b, name, ent, v);
      else storeDefault(ent, v);
    },
    configurable: true, enumerable: true,
  }, () => ({ value: localValue(E.current, name) }));
  localized.set(name, ent);
  return ent;
}
function makeLocal(b: EdBuffer, name: string) {
  const ent = localize(name);
  if (!b.locals) b.locals = new Map();
  if (!b.locals.has(name)) b.locals.set(name, ent.def);
}
function storeLocal(b: EdBuffer, name: string, ent: EdLocalized, value: SchemeValue) {
  const l = b.locals ?? (b.locals = new Map());
  const prev = ent.changed && l.has(name) ? l.get(name) : ent.def;
  l.set(name, value);
  if (prev !== value) ent.changed?.(b);
  return value;
}
function setLocal(b: EdBuffer, name: string, value: SchemeValue) {
  return storeLocal(b, name, localize(name), value);
}
function killLocal(b: EdBuffer, name: string) {
  const l = b.locals, ent = localized.get(name);
  if (!l) return;
  const prev = ent?.changed ? l.get(name) : undefined;
  if (l.delete(name) && ent?.changed && prev !== ent.def) ent.changed(b);
}
function localValue(b: Pick<Partial<EdBuffer>, 'locals'>, name: string) {
  const ent = localized.get(name);
  if (!ent) return L.get(name);
  return b && b.locals && b.locals.has(name) ? b.locals.get(name) : ent.def;
}
const defaultValue = (name: string) => { const ent = localized.get(name); return ent ? ent.def : L.get(name); };
function storeDefault(ent: EdLocalized, value: SchemeValue) {
  const prev = ent.def;
  ent.def = value;
  if (prev !== value) ent.changed?.(null);
}
function setDefault<T extends SchemeValue>(name: string, v: T): T { const ent = localized.get(name); if (ent) storeDefault(ent, v); else L.set(name, v); return v; }
L.hooking.defaultValue = defaultValue;
/* Run F with (edit-origin) answering ORIGIN: remote, server, disk or agent (E1 applies edits with it). */
function withOrigin<T>(origin: string, f: () => T): T { const save = E.editOrigin; E.editOrigin = origin; try { return f(); } finally { E.editOrigin = save; } }
/* Run F, the work of an AI tool: each program started meanwhile gets BRAIN_AGENT=1 in its environment, with
   which second-brain acts as an agent and never with the owner's sign-in. */
let agentAtWork = false;
function asAgent<T>(f: () => T): T { const save = agentAtWork; agentAtWork = true; try { return f(); } finally { agentAtWork = save; } }
/* The same for a generator, step by step: what runs while it waits is not the tool's. */
function* asAgentG<T>(body: Generator<SchemeValue, T, SchemeValue>): Generator<SchemeValue, T, SchemeValue> {
  let done = false;
  try {
    let step = asAgent(() => body.next());
    while (!step.done) {
      let value: SchemeValue, thrown: unknown, failed = false;
      try { value = yield step.value; } catch (e) { thrown = e; failed = true; }
      step = asAgent(() => failed ? body.throw(thrown) : body.next(value));
    }
    done = true;
    return step.value;
  } finally { if (!done) asAgent(() => body.return(undefined!)); }
}
const agentEnv = (env?: Record<string, string | null>) => agentAtWork ? { ...env, BRAIN_AGENT: '1' } : env;
/* A command, a timer and what runs between two commands have a number each. In a shared buffer the edits with one number
   are one undo step (sync.ts); a command that waits gets its number back after a timer. */
let steps = 0, commandStep = 0;
function nextStep() { return E.cmdSeq = steps = Math.max(steps, E.cmdSeq) + 1; }
/* Before the first edit that a timer makes in B, that a command makes in a text beside its own, or that code makes outside
   any command (a process filter, an AI tool): where the undo step of it begins. Outside commands it ends with the callback,
   before the next command, or when the history is used. */
function beginSideEdit(b: EdBuffer) {
  if (b.shared || sideUndo.get(b)?.timer === timerActive) return;
  if (timerActive) { if (E.suppressUndo && cursorUndoScope.has(b)) return; }
  else if (E.editOrigin !== 'local' || cursorUndoScope.has(b) || !b.file && !(b as Buffer)._history?.tree) return;
  else if (!E.running && b.pendingUndo) return; // a part of the insertion
  // Close any pending Insert group before this first edit, not on a read-only tick.
  flushPendingUndo(b);
  finishSideEdit(b);
  sideUndo.set(b, { before: snap(b), timer: timerActive });
}
/* Make the step of the side edits in B so far, up to END when another step begins there. */
function finishSideEdit(b: EdBuffer, end?: EdSnap) {
  const side = sideUndo.get(b);
  if (!side) return;
  sideUndo.delete(b);
  const before = unrecorded(b, side.before);
  if (end && end.ver <= before.ver) return; // all of it belongs to the step that begins at END
  if (end || changedSince(b, before.ver)) recordUndo(b, before, false, undefined, end);
  else advanceNeutralHistory(b, before);
  endTypeRun(b);
}
/* What is typed next is a step of its own. */
function endTypeRun(b: EdBuffer) { const h = (b as Buffer)._history; if (h) h.typeRun = SELF_INSERT_LIMIT; }
function finishSideEdits() {
  for (const [b, { timer }] of sideUndo) if (timer === timerActive) {
    if (timer && E.noUndo) sideUndo.delete(b); else finishSideEdit(b);
  }
}
/* One change: hooks, the rope, the log, the markers. WHOLE is the whole new text when the caller has it
   (assigning b.text), so a large replacement resets the rope instead of splicing it, unless a hook edited
   the buffer first: WHOLE lacks that edit, which is in the log. */
function editOne(b: EdBuffer, pos: number, n: number, ins: string, out: EdAppliedOp[], whole?: string) {
  const ver = b.ver, { EdOT } = globalThis;
  // An edit of one half of a character is one of the whole character, with the same text after it.
  if (EdOT.splitsPair(b.rope, pos)) { ins = b.rope.slice(--pos, pos + 1) + ins; n++; }
  if (EdOT.splitsPair(b.rope, pos + n)) ins += b.rope.slice(pos + n, pos + ++n);
  hooks.checkEdit?.(b, pos, n, ins);
  const hk = changeHooks();
  if (hk) runChangeHook(b, 'before-change-functions', [pos + 1, pos + n + 1]);
  if (pos + n > b.rope.length) signal('args-out-of-range', 'A change hook removed the text to change');
  checkWritableText(b, pos, pos + n);
  let removed: string;
  if (n || ins) beginSideEdit(b);
  if (whole !== undefined && b.ver === ver && n + ins.length > (whole.length >> 1)) { removed = b.rope.slice(pos, pos + n); b.rope.reset(whole); if (removed || ins) logEdit(b as Buffer, pos, removed, ins); }
  else removed = ropeEdit(b, pos, n, ins);
  if (removed || ins) {
    const last = b.log.at(-1), entry = last?.v === b.ver ? last : null;
    if (entry) keepProperties(b, entry, false);
    shiftMarkers(b, pos, removed.length, ins.length, entry);
    out.push([pos, removed, ins]);   // before the hooks: C-g in one leaves the edit
  }
  if (hk) runChangeHook(b, 'after-change-functions', [pos + 1, pos + ins.length + 1, removed.length]);
}
/* The one way text changes (R6.8): OPS, an array of [pos, del, ins] applied in order, change the rope,
   shift every marker, append to the log, run the change hooks with (edit-origin) = ORIGIN (local when
   absent: a command), bump b.ver (logEdit) and schedule redisplay. Local commands, remote batches,
   reverts and undo all come through here; hooks.applied tells the protocol client (sync.ts). Returns
   the ops as applied, with the removed text read from the buffer. */
const announcing = new Map<EdBuffer, () => void>(); // of the applyOps at work in it: publish what it has changed so far
function applyOps(b: EdBuffer, ops: EdEditOp[], origin?: string, whole?: string) {
  checkReplayWrite(b);
  if (checkedTransaction) return checkedTransaction.hookEdits(b, ops, origin);
  if (inBufferEditPlan(b)) return stageReplayOps(editReplay!, ops);
  if (b.excerptList) {
    if ((origin ?? E.editOrigin) !== 'local') return denyList(b, 'Only local commands can edit an excerpt list');
    return globalThis.EdCursors?.preview(b, ops, origin) ?? withListCommand(b, c => stageListOps(c, ops));
  }
  const eff = origin || E.editOrigin;
  if (rawLanguageBuffers.has(b)) {
    const t = inlineRunning;
    if (!t?.list?.raw || t.view !== b || eff !== 'local')
      return signal('user-error', 'This private excerpt context has no active local command');
    return stageRawLanguage(t, ops);
  }
  if (b.excerpt) {
    if (eff !== 'local') return denyExcerpt(b, 'Only local commands can edit a fence view');
    return withExcerptCommand(b, c => stageExcerptOps(c, ops));
  }
  const preview = globalThis.EdCursors?.preview(b, ops, origin);
  if (preview) return preview;
  const out: EdAppliedOp[] = [];
  // Off-current formatters and background edits can record undo immediately
  // after this call, without an enclosing command pin. Soft trimming must
  // not discard the head of the very batch we are still applying.
  const before = b.ver, pin = b.pin, live = bufferLive(b), tail = b.pt === b.rope.length;
  b.pin = Math.min(before, pin);
  // A change hook edits B in the middle of this: what is changed already is announced first, in the order it happened.
  const outer = announcing.get(b);
  outer?.();
  let announced = 0;
  const announce = () => { const some = announced ? out.slice(announced) : out.slice(); announced = out.length; publishEdits(b, some, eff, tail); };
  announcing.set(b, announce);
  try {
    withOrigin(eff, () => {
      for (const op of ops) {
        const pos = op[0], n = typeof op[1] === 'string' ? op[1].length : op[1], ins = op[2];
        editOne(b, pos, n, ins, out, whole);
        if (live && !bufferLive(b)) break;
      }
    });
  }
  catch (e) { announce(); throw e; }   // what was applied before a hook ended the batch
  finally { b.pin = pin; if (outer) announcing.set(b, outer); else announcing.delete(b); }
  // A modifying callback may have made another edit of the same length.
  if (whole !== undefined && b.ver === before + out.length && b.rope.length === whole.length) b.rope.flat = whole;
  announce();
  if (live) checkHookLeft(b);   // after the edit is handed on: what the command writes next would go to another buffer
  return out;
}

type EditReplay = {
  pin: BufferEditTarget; draft: EdBuffer; ops: EdAppliedOp[]; units: number;
  threads: WeakSet<SchemeThreadState>; marks: Set<string>;
  failedLines: number; failure?: string; // lines on which a key of :normal failed, and what the first one said
  messages: string[]; messageUnits: number; effects: (() => void)[]; failed: boolean;
  outer?: EditReplay;
  handler?: { writer?: Rope; offset: number; occurrence?: EdListOccurrence };
};
let editReplay: EditReplay | undefined;
// Scheme always has a thread state here, including its synchronous main thread.
/* A command that the draft of :g cannot run cancels all of it; one that merely finds nothing does not. */
const refusals = new WeakSet<object>();
function refuse(text: string): never {
  const e = new SchemeError('user-error', text, []);
  refusals.add(e);
  throw e;
}
const ownsEditReplay = () => !!editReplay?.threads.has(L.S.threadState!);
function checkReplayWrite(b: EdBuffer) {
  if (ownsEditReplay() && !inBufferEditPlan(b)) {
    editReplay!.failed = true;
    signal('user-error', 'Cannot write outside the checked replay draft');
  }
}
const inBufferEditPlan = (b = E.current) => editReplay?.draft === b;
function checkSaveContext() {
  checkedTransaction?.refuse('Cannot save during a checked change hook');
  if (inBufferEditPlan() || ownsEditReplay()) {
    editReplay!.failed = true;
    signal('user-error', 'Cannot save during a checked edit draft');
  }
  if (dispatchingParkedInput) signal('user-error', 'File command cancelled: its source or window changed');
}
const inputBuffer = () => inBufferEditPlan() ? editReplay!.pin.buffer : E.current;
function typedEditSource(b: EdBuffer) {
  return editReplay?.handler && editReplay.draft === b ? editReplay.pin.buffer : b;
}
function requireLocalReplay(cmd: SchemeValue) {
  if ((inBufferEditPlan() || ownsEditReplay()) && (!L.prop(cmd, 'checked-edit-replay') || E.register === '+' || E.register === '*'))
    refuse(`${L.cmdName(cmd)} is not available in a checked buffer replay`);
}

function stageReplayOps(d: EditReplay, ops: EdEditOp[]) {
  const b = d.draft, out: EdAppliedOp[] = [];
  d.pin.validate();
  checkRO(b);
  for (const [pos, del, ins] of ops) {
    const n = typeof del === 'string' ? del.length : del;
    if (!Number.isSafeInteger(pos) || pos < 0 || !Number.isSafeInteger(n) || n < 0 || pos + n > b.rope.length)
      return refuse('Checked replay edit is outside the buffer');
    checkRestriction(b, pos, pos + n);
    checkWritableText(b, pos, pos + n);
    if (!n && !ins) continue;
    d.units += n + ins.length + 32;
    if (d.units > LOG_UNITS) refuse('Checked replay exceeds the undo budget');
    const h = d.handler;
    if (h && !h.writer) {
      const owner = d.pin.buffer, o = h.occurrence;
      if (owner.excerptList) {
        if (!o) return denyList(owner, 'No writable live excerpt at point');
        h.writer = o.source.rope.stage(o.start, o.end).local;
        b.rope = owner.excerptList.draftReader(o, h.writer) as Rope;
      } else if (owner.excerpt || rawLanguageBuffers.has(owner)) {
        const range = rawLanguageBuffers.has(owner) ? inlineRunning?.list?.raw?.range : activeExcerpt(owner)?.range;
        h.writer = b.rope = range && !range.projection && range.rope instanceof globalThis.Rope
          ? range.rope.stage(range.start, range.end).local : new globalThis.Rope(b.rope.slice());
      } else h.writer = b.rope = b.rope.fork();
    }
    const writer = h?.writer ?? b.rope, at = pos - (h?.offset ?? 0);
    if (h?.occurrence && (at < h.occurrence.lo - h.occurrence.start ||
        at + n > writer.length - (h.occurrence.end - h.occurrence.hi)))
      return denyList(d.pin.buffer, 'Edit crosses the accessible excerpt occurrence');
    const removed = writer.splice(at, n, ins);
    const op: EdAppliedOp = [pos, removed, ins];
    d.ops.push(op); out.push(op);
    b.ver++;
    moveRestriction(b, pos, n, ins.length);
    shiftMarkers(b, pos, n, ins.length);
    b.modified = true;
  }
  return out;
}

function beginBufferEditPlan() { return openEditPlan(); }
function openEditPlan(handler = false) {
  const outer = editReplay;
  if (outer && !inBufferEditPlan()) return signal('user-error', 'Another checked replay owns this command');
  if (outer && !handler) {
    const d = outer;
    let completed = false;
    return { commit() { completed = true; }, close() { if (!completed) d.failed = true; } };
  }
  const list = listLanguageDisplay(E.current) ?? (E.current.excerptList ? E.current : null);
  if (list && !handler) return denyList(list, 'Visit the source to run a nested edit plan');
  const pin = captureBufferEditTarget(), b = pin.buffer;
  pin.validate();
  const draft = new Buffer(' *edit plan*', false);
  const projection = b.excerpt;
  if (!handler && projection && b.rope.length > LOG_UNITS)
    return signal('user-error', 'Projected text exceeds the checked replay budget');
  // A declining handler (usually a space below fill-column) need not copy any text.
  draft.rope = handler ? b.rope : projection ? new globalThis.Rope(b.rope.slice(0, b.rope.length)) : b.rope.fork();
  draft.pt = b.pt; draft.mark = b.mark; draft.markActive = b.markActive;
  draft.visual = b.visual; draft.mode = b.mode; draft.evilState = b.evilState;
  draft.readOnly = b.readOnly;
  draft.restriction = b.restriction && { ...b.restriction };
  draft.locals = b.locals && new Map(b.locals);
  for (const k in b.marks) draft.marks[k] = b.marks[k];
  if (b.textProperties) draft.textProperties = new Map([...b.textProperties].map(([key, runs]) => [key, runs.map(r => ({ ...r }))]));
  const d: EditReplay = { pin, draft, ops: [], units: 0, messages: [], messageUnits: 0, effects: [], failed: false,
    threads: new WeakSet([L.S.threadState!]), marks: new Set(), failedLines: 0 };
  if (handler) {
    const occurrence = b.excerptList ? listCommands.get(b)?.occ ?? listOccurrence(b) ?? undefined : undefined;
    d.handler = { occurrence, offset: occurrence?.base ?? 0 };
    d.outer = outer;
  }
  const yanks = yankState(b);
  if (yanks !== E) privateYanks.set(draft, yanks);
  const saved = [yanks.registers, yanks.killRing, yanks.killIdx, E.ins, E.thisCommand, E.lastCommand, E.thisKeys,
    E.register, E.countStr, E.prefixArg, E.keepPrefix, E.uArg, E.uDigits, E.dotCand, E.dotLast, E.oneShot] as const;
  const event = L.get('last-command-event');
  yanks.registers = { ...yanks.registers };
  yanks.killRing = yanks.killRing.slice(); E.ins = null;
  E.register = null; E.countStr = ''; E.prefixArg = null; E.uArg = false; E.uDigits = null; E.dotCand = null; E.oneShot = 0;
  editReplay = d; E.current = draft;
  const close = () => {
    if (editReplay !== d) return;
    editReplay = outer;
    if (E.current === draft) E.current = b;
    [yanks.registers, yanks.killRing, yanks.killIdx, E.ins, E.thisCommand, E.lastCommand, E.thisKeys,
      E.register, E.countStr, E.prefixArg, E.keepPrefix, E.uArg, E.uDigits, E.dotCand, E.dotLast, E.oneShot] = saved;
    L.set('last-command-event', event);
  };
  return {
    close,
    commit(check?: (source: EdBuffer, draft: EdBuffer, edits: EdCursorPatch[]) => void) {
      pin.validate();
      if (d.failed) return signal('user-error', 'A nested edit was refused; nothing was applied');
      const registers = yanks.registers, kills = yanks.killRing, killIdx = yanks.killIdx, { dotLast } = E;
      const edits: EdCursorPatch[] = [];
      for (const { start, end, oldStart, oldEnd } of textChanges(d.ops)) {
        const ins = draft.rope.slice(start, end);
        if (ins !== b.rope.slice(oldStart, oldEnd)) edits.push({ pos: oldStart, del: oldEnd - oldStart, ins, target: start });
      }
      close();
      if (edits.length) check?.(b, draft, edits);
      const placed = () => {
        b.pt = clampPoint(b, draft.pt); b.mark = draft.mark; b.markActive = draft.markActive;
        afterTextPublication(b, () => {
          for (const name of d.marks) {
            const pos = draft.marks[name];
            if (pos === undefined) delete b.marks[name];
            else b.marks[name] = clampPoint(b, pos);
          }
          yanks.registers = registers; yanks.killRing = kills; yanks.killIdx = killIdx; E.dotLast = dotLast;
          for (const effect of d.effects) effect();
          for (const text of d.messages) message(text);
          if (d.failedLines) message(`Keys failed on ${d.failedLines === 1 ? '1 line' : `${d.failedLines} lines`}: ${d.failure}`);
        });
      };
      if (edits.length) applyBufferEdits(b, edits, pin, placed); else placed();
    },
  };
}

function typedHandler(ch: string) {
  const table = L.get('self-insert-handlers');
  return table instanceof Map && table.get(ch);
}
let invokingTypedHandler = false;
function dispatchTypedHandler(ch: string, count: number, check?: (source: EdBuffer, draft: EdBuffer, edits: EdCursorPatch[]) => void) {
  if (E.depth || invokingTypedHandler || count <= 0) return false;
  const hook = typedHandler(ch);
  if (!hook) return false;
  const plan = openEditPlan(true), keepMark = E.keepMark;
  invokingTypedHandler = true;
  let committed = false;
  try {
    const handled = L.callProc(L.toFn(hook), [ch.repeat(count)]);
    if (handled instanceof Promise) return signal('user-error', 'A self-insert handler must be synchronous');
    if (handled === false) return false;
    plan.commit(check);
    return committed = true;
  } finally {
    plan.close(); invokingTypedHandler = false;
    if (!committed) E.keepMark = keepMark;
  }
}

function checkSequencedOps(b: EdBuffer, ops: EdAppliedOp[], origin: string) {
  const check = hooks.checkEdit;
  if (check) withOrigin(origin, () => { for (const [pos, del, ins] of ops) check(b, pos, del.length, ins); });
  if (b.excerpt || b.excerptList || rawLanguageBuffers.has(b))
    signal('user-error', 'Sequenced edits require a physical source, not a projection');
}
/* The sequencer has proved these sequential splices against this physical rope.
   Do not call out (even for log maintenance) between splices. The matching
   version and history must be published before observers can run. A replica
   also verifies the deleted bytes: -1 means resnapshot, not publication. */
function installSequencedOps(b: EdBuffer, ops: EdAppliedOp[], origin: string) {
  checkedTransaction?.refuse('A replica edit cannot join a local checked transaction');
  return withOrigin(origin, () => {
    let count = 0, exact = true;
    for (const [pos, del, ins] of ops) {
      if (!del && !ins) continue;
      const removed = b.rope.splice(pos, del.length, ins);
      if (removed !== del) exact = false;
      const entry = logEdit(b as Buffer, pos, removed, ins, true, true);
      shiftMarkers(b, pos, removed.length, ins.length, entry);
      count++;
    }
    return exact ? count : -1;
  });
}
function notifySequencedOps(b: EdBuffer, ops: EdAppliedOp[], origin: string) {
  if (!ops.length) return;
  withOrigin(origin, () => {
    try { globalThis.EdExcerptLists?.pending(b); hooks.edited?.(b, null, { ops, ver: b.ver }); }
    catch (e) { console.error(e); }
    try { publishEdits(b, ops, origin); } catch (e) { console.error(e); }
  });
}

// Operations are disjoint in original coordinates, ordered right-to-left.
// Preserve the individual splices (and markers) unless a touching run would
// cross a CRLF at an intermediate step. Publish that run as a single hunk.
function joinDocumentOps(t: EdText, ops: EdAppliedOp[]) {
  let out = 0;
  for (let i = 0; i < ops.length;) {
    const first = i, end = ops[i][0] + ops[i][1].length;
    let right = t.charCodeAt(end), unsafe = false, start: number;
    do {
      const [p, , ins] = ops[i++];
      start = p;
      if (ins.length) {
        if (!safeJoin(ins.charCodeAt(ins.length - 1), right)) unsafe = true;
        right = ins.charCodeAt(0);
      }
      if (!safeJoin(t.charCodeAt(p - 1), right)) unsafe = true;
    } while (i < ops.length && ops[i][0] + ops[i][1].length === start);
    if (!unsafe) {
      if (out === first) out = i;
      else for (let k = first; k < i; k++) ops[out++] = ops[k];
      continue;
    }
    let text = '';
    for (let k = i - 1; k >= first; k--) text += ops[k][2];
    const next = t.charCodeAt(end);
    if (!safeJoin(t.charCodeAt(start - 1), text.length ? text.charCodeAt(0) : next) ||
        text.length && !safeJoin(text.charCodeAt(text.length - 1), next))
      signal('user-error', 'Edit joins across a CRLF or Unicode scalar boundary');
    ops[out++] = [start, t.slice(start, end), text];
  }
  ops.length = out;
}

function workspacePlan(b: EdBuffer, ops: EdEditOp[], budget: { count: number; units: number }) {
  const { rope, ver, mode, file, restriction: q } = b, low = q?.s, high = q?.e;
  const identity = () => {
    checkReplayWrite(b);
    if (b.shared || b.readOnly || b.fileFormat?.binary || b.excerpt || b.excerptList || !bufferLive(b) ||
        b.rope !== rope || b.ver !== ver || b.mode !== mode || b.file !== file ||
        b.restriction !== q || q?.s !== low || q?.e !== high)
      signal('user-error', 'Workspace edit target changed or is no longer editable');
  };
  identity();
  let descending = true, edge = rope.length;
  if ((budget.count += ops.length) > LOG_EDITS / 2) signal('user-error', 'Workspace edit exceeds the undo budget');
  for (const [pos, del, ins] of ops) {
    const n = typeof del === 'string' ? del.length : del;
    if (!Number.isSafeInteger(pos) || pos < 0 || !Number.isSafeInteger(n) || n < 0 || typeof ins !== 'string')
      signal('user-error', 'Invalid document edit or UTF-16 replacement');
    if (pos + n > edge) descending = false;
    edge = pos;
    budget.units += n + ins.length;
    if (budget.units > LOG_UNITS / 2) signal('user-error', 'Workspace edit exceeds the undo budget');
    if (!ins.isWellFormed()) signal('user-error', 'Invalid UTF-16 replacement');
  }
  const r = descending ? rope : rope.fork(), plan: EdAppliedOp[] = [];
  let delta = 0, first = rope.length, last = 0;
  for (const [pos, del, ins] of ops) {
    const n = typeof del === 'string' ? del.length : del, end = pos + n;
    if (end > r.length || q && (pos < q.s || end > q.e + (descending ? 0 : delta)) || !excerptGap(r, pos) || !excerptGap(r, end))
      signal('user-error', 'Invalid document edit range or CRLF/Unicode boundary');
    if (!descending) {
      const right = r.charCodeAt(end);
      if (!safeJoin(r.charCodeAt(pos - 1), ins.length ? ins.charCodeAt(0) : right) || ins.length && !safeJoin(ins.charCodeAt(ins.length - 1), right))
        signal('user-error', 'Edit joins across a CRLF or Unicode scalar boundary');
    }
    const removed = descending ? r.slice(pos, end) : r.splice(pos, n, ins);
    if (typeof del === 'string' && removed !== del) signal('user-error', 'The text to replace no longer matches');
    first = Math.min(first, pos); last = Math.max(last, descending ? end : end - delta);
    delta += ins.length - n;
    plan.push([pos, removed, ins]);
  }
  if (descending) joinDocumentOps(rope, plan);
  const check = () => {
    identity();
    if (!b.textProperties?.has('read-only')) return;
    if (descending) { for (const [p, del] of plan) checkProtectedText(b, p, p + del.length); }
    else if (planHitsReadOnlyText(b, plan)) signal('text-read-only', 'Text is read-only');
  };
  check();
  return { b, ops: plan, changed: plan.some(([, del, ins]) => del !== ins), check, first, last };
}

// Only synchronous local writes can participate. Keep the rope's identity
// (readers pin it), share its immutable chunks, and journal only buffers a
// splice or hook actually touches. No observer or undo tree sees tentative
// edits. A before-hook may veto or change protections, but may not write text.
type WorkspaceLink = { buffer: WeakRef<EdBuffer>; name: string; node: number }[];
type CheckedSource = { b: EdBuffer; before: EdSnap; earlier?: EdSnap; scope?: EdSnap; rollback(): void; preserveLog(): void;
  ops: EdAppliedOp[]; oldLen: number; pre: number; suf: number; edge?: MappedEdge };
type WorkspacePlan = { b: EdBuffer; ops: EdAppliedOp[]; changed: boolean; check(): void; first: number; last: number };
function backupSource(b: EdBuffer): CheckedSource {
  const before = snap(b), scope = cursorUndoScope.get(b);
  before.cursors = globalThis.EdCursors?.snapshot(b);
  before.cursorEdits = [];
  const begun = b.pendingUndo ?? scope, base = begun && unrecorded(b, begun);
  const earlier = base && base.ver < before.ver && changedSince(b, base.ver)
    ? { ...base, cursorEdits: undoEntries(b, base.ver, before.ver) } : undefined;
  if (earlier) earlier.cursorUnits = earlier.cursorEdits.reduce(undoEntryUnits, 0);
  const length = b.log.length, units = (b as Buffer)._logUnits;
  // Appends need only a length checkpoint unless hard trimming evicts the prefix.
  let log: EdLogEntry[] | undefined;
  const preserveLog = () => { log ??= b.log.slice(0, length); };
  const { dirtyGeneration, folds, _ownerFolds, _foldVer, _foldPre } = b;
  const rollback = () => {
    if (log) { b.log.length = 0; b.log.push(...log); }
    else b.log.length = length;
    (b as Buffer)._logUnits = units;
    b.ver = before.ver; b.modified = before.modified; b.dirtyGeneration = dirtyGeneration;
    Object.assign(b, { folds, _ownerFolds, _foldVer, _foldPre });
    invalidateExcerptSyntax(b);
  };
  return { b, before, earlier, scope, rollback, preserveLog, ops: [], oldLen: b.rope.length,
    pre: b.rope.length, suf: b.rope.length };
}
class LocalTextTransaction {
  readonly sources = new Map<EdBuffer, CheckedSource>();
  private readonly positions = new Map<EdBuffer, () => void>();
  private readonly reversals: (() => void)[] = [];
  readonly effects: (() => void)[] = [];
  private failure = '';
  private units = 0;
  private count = 0;
  allowHookText = false;
  mappedSource?: EdBuffer;
  refuse(reason: string): never { this.failure = reason; return signal('user-error', reason); }
  check() {
    if (this.failure) signal('user-error', this.failure);
    for (const { b, before, ops } of this.sources.values()) {
      if (!bufferLive(b) || b.shared || b.readOnly || b.fileFormat?.binary || b.ver !== before.ver + ops.length)
        this.refuse(`${b.name}: the source changed during a checked transaction`);
    }
  }
  coordinates(b: EdBuffer) {
    if (this.positions.has(b) || !bufferLive(b)) return;
    const { pt, markActive, restriction, visual, lastStart } = b, s = restriction?.s, e = restriction?.e;
    const markers = new Map([...b.markers].map(m => [m, { pos: m.pos, dead: m.dead,
      binding: m instanceof Marker ? m.binding : undefined, type: m instanceof Marker ? m.type : undefined }]));
    const named = new Map((b as Buffer)._marks);
    const textFaceTick = b.textFaceTick, properties = b.textProperties &&
      new Map([...b.textProperties].map(([key, runs]) => [key, runs.map(r => ({ ...r }))]));
    const ws = allWindows().filter(w => w.buffer === b).map(w => [w, w.pt, w.start] as const);
    this.positions.set(b, () => {
      Object.assign(b, { pt, markActive, restriction, visual, lastStart, textProperties: properties, textFaceTick });
      if (restriction) { restriction.s = s!; restriction.e = e!; }
      for (const [w, p, start] of ws) if (w.buffer === b) { w.pt = p; w.start = start; }
      for (const m of b.markers) if (!markers.has(m)) {
        b.markers.delete(m); if (m instanceof Marker && m.buffer === b) { m.buffer = null; m.pos = null; }
      }
      for (const [m, saved] of markers) {
        b.markers.add(m); m.pos = saved.pos; m.dead = saved.dead;
        if (m instanceof Marker) { m.buffer = b; m.type = saved.type!; m.binding = saved.binding!; }
      }
      const table = (b as Buffer)._marks; table.clear(); for (const [k, m] of named) table.set(k, m);
    });
  }
  source(b: EdBuffer) {
    let s = this.sources.get(b);
    if (!s) {
      this.coordinates(b);
      this.sources.set(b, s = backupSource(b));
    }
    return s;
  }
  rollback() {
    for (let i = this.reversals.length - 1; i >= 0; i--) this.reversals[i]();
    for (const s of this.sources.values()) s.rollback();
    for (const restore of this.positions.values()) restore();
  }
  splice(b: EdBuffer, op: EdAppliedOp, replay?: LocalMove) {
    const [p, del, ins] = op;
    this.units += del.length + ins.length + ENTRY_UNITS;
    if (++this.count > LOG_EDITS / 2 || this.units > LOG_UNITS)
      this.refuse('Checked edit and hook changes exceed the undo budget');
    const s = this.source(b);
    this.reversals.push(b.rope.spliceCheckpoint(p, del.length));
    if (b.rope.splice(p, del.length, ins) !== del) this.refuse(`${b.name}: the text to replace no longer matches`);
    const entry = logEdit(b as Buffer, p, del, ins, true, true);
    s.before.cursorEdits!.push(entry); s.before.cursorUnits = undoEntryUnits(s.before.cursorUnits ?? 0, entry);
    if (replay) {
      const { entry, undo } = replay, map = undo ? inverseMarkersMoved : markersMoved, saved = map.get(entry);
      this.reversals.push(() => { if (saved) map.set(entry, saved); else map.delete(entry); });
      replayMarkers(b, entry, undo);
    } else shiftMarkers(b, p, del.length, ins.length, entry);
    s.ops.push(op); s.pre = Math.min(s.pre, p); s.suf = Math.min(s.suf, b.rope.length - p - ins.length);
    b.modified = true;
    return entry;
  }
  hookEdits(b: EdBuffer, ops: EdEditOp[], origin?: string) {
    if (this.mappedSource && this.mappedSource !== b)
      this.refuse('A mapped edit and its change hooks must stay in the same source buffer');
    if (!this.allowHookText) this.refuse('A checked before-change or history hook may not modify text');
    if (!bufferLive(b) || b.shared || b.excerpt || b.excerptList || b.readOnly || b.fileFormat?.binary || (origin ?? E.editOrigin) !== 'local')
      this.refuse('A checked change hook can edit only writable local source buffers');
    const out: EdAppliedOp[] = [];
    try {
      for (const [p, del, ins] of ops) {
        const n = typeof del === 'string' ? del.length : del;
        checkDocumentRange(b, p, p + n);
        const old = b.rope.slice(p, p + n);
        if (typeof del === 'string' && old !== del) this.refuse('A hook edit no longer matches its source');
        if (old === ins) continue;
        hooks.checkEdit?.(b, p, n, ins);
        const op: EdAppliedOp = [p, old, ins];
        this.splice(b, op); out.push(op);
      }
    } catch (e) { this.failure = errorText(e); throw e; }
    return out;
  }
  afterHooks(allowWrites: boolean) {
    if (inChangeHook || E.inhibitModHooks) return;
    this.allowHookText = allowWrites;
    // Hook edits are sequential additions, not new invocations of the
    // modification hooks. Capture the original invocation ranges up front.
    const calls = [...this.sources.values()].map(s => ({ s, pre: s.pre, end: s.b.rope.length - s.suf,
      old: s.oldLen - s.suf - s.pre, start: s.ops.length }));
    for (let { s, pre, end, old, start } of calls) {
      for (let i = start; i < s.ops.length; i++) {
        const [p, del, ins] = s.ops[i];
        pre = globalThis.EdOT.shiftMarker(pre, 'before', p, del.length, ins.length);
        end = globalThis.EdOT.shiftMarker(end, 'after', p, del.length, ins.length);
      }
      runChangeHook(s.b, 'after-change-functions', [pre + 1, end + 1, old], true);
    }
    this.allowHookText = false;
  }
  publish(move?: () => void) {
    const link: WorkspaceLink | undefined = !move && this.sources.size > 1 ? [] : undefined;
    for (const { b } of this.sources.values()) {
      if (b.folds?.length) { b.folds = []; b._ownerFolds = undefined; b._foldVer = (b._foldVer ?? 0) + 1; }
      globalThis.EdExcerptLists?.pending(b);
      notifyPublication(() => globalThis.EdCursors?.edited(b));
    }
    if (move) move();
    else for (const { b, before, earlier, scope, edge } of this.sources.values()) {
      if (earlier) recordUndo(b, earlier, false, undefined, before);
      else if (b.pendingUndo || scope) advanceNeutralHistory(b, unrecorded(b, (b.pendingUndo ?? scope)!), before.ver);
      b.pendingUndo = null;
      recordUndo(b, before, false, edge);
      if (link) {
        const node = (b as Buffer)._history!.tree!.current;
        node.data.link = link; link.push({ buffer: new WeakRef(b), name: b.name, node: node.id });
      }
      if (scope) Object.assign(scope, snap(b), {
        cursors: before.cursors && globalThis.EdCursors?.snapshot(b, before.cursors.window) });
    }
    for (const { b, before, ops } of this.sources.values()) {
      notifyPublication(() => hooks.edited?.(b, null, { ops, ver: before.ver + ops.length }));
      notifyPublication(() => hooks.excerptChanged?.(b, ops));
      notifyPublication(() => hooks.applied?.(b, ops, E.editOrigin));
      for (const f of E.frames) if (f.sel && leaves(f.wroot).some(w => w.buffer === b)) frameEvent('edited', f, b);
    }
    for (const effect of this.effects) notifyPublication(effect);
    if (this.sources.size) scheduleRender();
  }
}
function prepareChecked(f: (tx: LocalTextTransaction) => void, tx = new LocalTextTransaction()) {
  if (checkedTransaction) checkedTransaction.refuse('Cannot nest checked transactions in a change hook');
  checkedTransaction = tx;
  try { f(tx); tx.check(); }
  catch (e) { checkedTransaction = undefined; tx.rollback(); throw e; }
  finally { checkedTransaction = undefined; }
  return tx;
}
// Check the normal visit observers synchronously, never across file I/O.
// The installer binds the clean disk image before entering the guard; a hook
// must not edit another target just because its file is visited later.
function checkedVisitInstallation<T extends EdBuffer | null>(install: (protectHooks: () => void) => T): T {
  if (checkedTransaction) checkedTransaction.refuse('Cannot start a checked visit inside a change hook');
  const tx = new LocalTextTransaction();
  let live = true;
  try {
    const b = install(() => {
      if (!live) signal('user-error', 'Checked file visit already finished');
      checkedTransaction = tx;
    });
    for (const effect of tx.effects) notifyPublication(effect);
    tx.check(); // Includes refusals swallowed by a visit hook.
    return b;
  } catch (e) {
    checkedTransaction = undefined;
    tx.rollback();
    throw e;
  } finally { live = false; checkedTransaction = undefined; }
}
function takeValidation(c: EcExcerptCommand | EcListCommand) {
  const tx = c.validation; c.validation = undefined; return tx;
}
function applyWorkspaceOps(batches: { b: EdBuffer; ops: EdEditOp[] }[], own: EdBuffer | null, validate?: () => void,
    beforePublish?: (participants: Iterable<EdBuffer>) => void) {
  const scope = own && cursorUndoScope.get(own);
  if (scope) scope.checkedWorkspace = true;
  if (timerActive || excerptCallbackOutsideCommand || inChangeHook || globalThis.EdCursors?.replaying() || E.editOrigin !== 'local')
    signal('user-error', 'A workspace edit requires its own local editing context');
  const seen = new Set<EdBuffer>(), budget = { count: 0, units: 0 };
  const plans = batches.map(({ b, ops }) => {
    if (seen.has(b)) signal('user-error', 'Duplicate workspace edit target');
    seen.add(b);
    return workspacePlan(b, ops, budget);
  });
  publishWorkspace(plans, validate, beforePublish);
}
function publishWorkspace(plans: WorkspacePlan[], validate?: () => void, beforePublish?: (participants: Iterable<EdBuffer>) => void,
    replay?: Map<EdBuffer, LocalMove[]>, move?: () => void) {
  const tx = prepareChecked(tx => {
    validate?.();
    for (const { b, ops, changed, first, last } of plans) {
      if (!changed) continue;
      for (const [p, del, ins] of ops) if (del !== ins) hooks.checkEdit?.(b, p, del.length, ins);
      runChangeHook(b, 'before-change-functions', [first + 1, last + 1], true);
    }
    validate?.();
    for (const p of plans) p.check();
    tx.check();
    for (const { b, ops } of plans)
      for (const [i, op] of ops.entries()) if (op[1] !== op[2]) tx.splice(b, op, replay?.get(b)?.[i]);
    tx.afterHooks(!replay);
    beforePublish?.(tx.sources.keys());
  });
  if (replay) for (const [b, ops] of replay) excerptReplayBatches.set(tx.sources.get(b)!.ops, ops);
  tx.publish(move);
}
/* An edit from elsewhere can take the character that Normal state's point was on; a command puts point right as it ends. */
function settlePoint(b: EdBuffer) { if (!E.running && !b.visual) hooks.clampPoint?.(b); }
/* TAIL: point was at the end of the text before, and goes on following what others append. */
function publishEdits(b: EdBuffer, out: EdAppliedOp[], origin: string, tail = false) {
  if (!out.length) return;
  if (origin !== 'local' && !(tail && b.pt === b.rope.length && out.every(([, del]) => !del))) settlePoint(b);
  hooks.excerptChanged?.(b, out);
  globalThis.EdCursors?.edited(b);
  hooks.applied?.(b, out, origin);
  for (const f of E.frames) if (f.sel && leaves(f.wroot).some(w => w.buffer === b)) frameEvent('edited', f, b);
  scheduleRender();
}

function undoEntries(b: EdBuffer, from: number, to: number) {
  if (from === to) return [];
  const end = b.log.length - (b.ver - to), start = end - (to - from);
  if (start < 0 || b.log[start]?.v !== from + 1)
    return signal('user-error', 'Earlier changes exceed the undo budget for this edit');
  return b.log.slice(start, end);
}
const undoEntryUnits = (total: number, entry: EdLogEntry) => total + entry.del.length + entry.ins.length + ENTRY_UNITS;
/* Refuse an atomic edit of UNITS that would make the step it belongs to too large, before it changes anything. */
function checkAtomicUndo(b: EdBuffer, units: number) {
  const capture = cursorUndoScope.get(b) ?? sideUndo.get(b)?.before, from = capture && unrecorded(b, b.pendingUndo ?? capture).ver;
  const most = (b as Buffer)._logUnits + b.log.length * ENTRY_UNITS;
  if (from !== undefined && units + most > LOG_KEPT) units = undoEntries(b, from, b.ver).reduce(undoEntryUnits, units);
  if (units > LOG_KEPT) signal('user-error', 'Atomic edit exceeds the undo budget');
}
/* Patches are disjoint in the original revision. Apply right-to-left so their
   offsets stay valid, then sweep the sorted markers once in that same space. */
function applyCursorEdits(b: EdBuffer, edits: EdCursorPatch[], finish?: () => void, preflight?: () => void, pin?: EdBufferEditPin) {
  checkReplayWrite(b);
  checkedTransaction?.refuse('A checked change hook cannot launch a cursor edit');
  if (b.excerptList) denyList(b, 'Multiple-cursor edits require one live occurrence');
  if (b.excerpt) denyExcerpt(b, 'Multiple-cursor editing is not available in a fence view');
  const ver = pin?.version ?? b.ver;
  const validate = () => {
    pin?.validate();
    if (b.ver !== ver) signal('user-error', 'A change hook modified the buffer before the batch edit');
  };
  checkRO(b);
  preflight?.();
  validate();
  const first = edits[0].pos, last = edits.at(-1)!, end = last.pos + last.del;
  const hk = changeHooks();
  if (hk) {
    runChangeHook(b, 'before-change-functions', [first + 1, end + 1]);
    validate();
    preflight?.();
  }
  checkRO(b);
  for (const { pos, del } of edits) { checkRestriction(b, pos, pos + del); checkWritableText(b, pos, pos + del); }
  if (preflight) beginSideEdit(b);
  if (preflight || cursorUndoScope.get(b)?.cursors) {
    let units = 0;
    for (const edit of edits) units += edit.del + edit.ins.length + ENTRY_UNITS;
    checkAtomicUndo(b, units);
  }
  validate();
  const out: EdAppliedOp[] = [], entries: EdLogEntry[] = [];
  for (let i = edits.length - 1; i >= 0; i--) {
    const { pos, del, ins } = edits[i], removed = b.rope.splice(pos, del, ins);
    entries[i] = logEdit(b as Buffer, pos, removed, ins, !!preflight);
    if (b.textProperties) shiftTextProperties(b, pos, del, ins.length);
    out.push([pos, removed, ins]);
  }
  const sw = selWin();
  b.pt = cursorPatchPoint(edits, b.pt, true);
  for (const w of allWindows()) if (w.buffer === b && w !== sw) w.pt = cursorPatchPoint(edits, w.pt, true);
  const sorted = [...b.markers].filter(m => m.pos !== null).sort((a, z) => a.pos! - z.pos!);
  const remember = (i: number, m: EdMarker | EdTempMarker, p: number, q: number) => {
    const entry = entries[i];
    let moved = markersMoved.get(entry);
    if (!moved) markersMoved.set(entry, moved = []);
    moved.push([m, p, !!m.dead, q]);
  };
  let at = -1;
  for (const m of sorted) {
    const p = m.pos!;
    while (at + 1 < edits.length && edits[at + 1].pos <= p) at++;
    if (at < 0) continue;
    const edit = edits[at], edge = edit.pos + edit.del;
    const inside = p < edge || !edit.del && p === edge;
    const q = inside ? edit.pos + ((m as EdMarker).type === 'after' ? edit.ins.length : 0) : p + edit.ins.length - edit.del;
    if (edit.del && p > edit.pos && p <= edge) remember(at, m, p, q);
    if (edit.del && inside) m.dead = true;
    // A marker at an adjacent left deletion's end is first visited by the
    // right patch, then by the left one if it still sits on the boundary.
    const prev = edits[at - 1];
    if (prev?.del && q === p && p === edit.pos && prev.pos + prev.del === p)
      remember(at - 1, m, p, p + prev.ins.length - prev.del);
    m.pos = q + edit.target - edit.pos;
  }
  b.modified = true;
  notifyPublication(finish);
  if (preflight) {
    try { hooks.edited?.(b, null, { ops: out, ver: b.ver }); }
    catch (e) { reportError(e); }
  }
  notifyPublication(() => publishEdits(b, out, E.editOrigin));
  if (hk) notifyPublication(() => runChangeHook(b, 'after-change-functions', [first + 1, last.target + last.ins.length + 1, end - first]));
}
/* The caller supplies disjoint, ascending ranges in one revision. Fence
   drafts and cursor visits already stage all edits before publishing them.
   Else use the disjoint-splice path and call observers only after the commit. */
function applyBufferEdits(b: EdBuffer, edits: EdCursorPatch[], pin?: EdBufferEditPin, finish?: () => void) {
  checkReplayWrite(b);
  for (const { pos, del, ins } of edits) {
    if (!excerptGap(b.rope, pos) || !excerptGap(b.rope, pos + del) || !ins.isWellFormed())
      signal('user-error', 'Edit crosses a CRLF or Unicode scalar boundary');
  }
  if (b.excerptList && !globalThis.EdCursors?.replaying()) {
    pin?.validate();
    const ops = edits.map(({ pos, del, ins }): EdEditOp => [pos, del, ins]).reverse();
    if (!pin) { applyOps(b, ops); finish?.(); return; }
    applyCheckedListOps(b, ops, () => pin.validate(true), { finish });
    return;
  }
  if (rawLanguageBuffers.has(b)) {
    pin?.validate();
    checkRO(b);
    applyOps(b, edits.map(({ pos, del, ins }): EdEditOp => [pos, del, ins]).reverse());
    finish?.();
    return;
  }
  const preflight = () => {
    checkRO(b);
    for (const { pos, del, ins } of edits) {
      checkRestriction(b, pos, pos + del);
      checkWritableText(b, pos, pos + del);
      hooks.checkEdit?.(b, pos, del, ins);
    }
  };
  if (edits.some(({ del, ins }) => !del && !ins)) {
    pin?.validate();
    checkRO(b);
    for (const { pos, del, ins } of edits) if (!del && !ins) {
      checkRestriction(b, pos, pos);
      checkWritableText(b, pos, pos);
      if (b.excerpt) {
        const physical = excerptSourcePoint(b, pos);
        if (physical === null) return denyExcerpt(b, 'Insertion site is outside the accessible fence body');
        checkWritableText(b.excerpt.source!, physical, physical);
      }
    }
    edits = edits.filter(({ del, ins }) => del || ins);
  }
  if (!edits.length) { pin?.validate(); checkRO(b); finish?.(); return; }
  if (inBufferEditPlan(b)) {
    pin?.validate();
    const d = editReplay!, owner = d.pin.buffer;
    const bounds = pin?.normalizeNewlines && owner.excerpt ? excerptBounds(owner) : null;
    stageReplayOps(d, edits.map(({ pos, del, ins }): EdEditOp =>
      [pos, del, bounds ? fenceNewlines(b, owner, bounds, pos, ins) : ins]).reverse());
    finish?.();
    return;
  }
  if (pin && b.excerpt) {
    pin.validate();
    checkRO(b);
    const bounds = excerptBounds(b);
    if (!bounds) return denyExcerpt(b, 'Fence command cancelled: its source or window changed');
    const ops = edits.map(({ pos, del, ins }): EdEditOp => {
      checkWritableText(b, pos, pos + del);
      return [pos, del, pin.normalizeNewlines ? fenceNewlines(b, b, bounds, pos, ins) : ins];
    }).reverse();
    applyCheckedExcerptOps(b, ops, () => pin.validate(true), { finish });
    return;
  }
  if (b.excerpt || b.excerptList || globalThis.EdCursors?.replaying()) {
    preflight();
    pin?.validate();
    const ops = edits.map(({ pos, del, ins }): EdEditOp => [pos, del, ins]).reverse();
    if (b.excerpt || b.excerptList || globalThis.EdCursors?.preview(b, ops)) {
      if (b.excerpt || b.excerptList) applyOps(b, ops);
      b.modified = true;
      finish?.();
      return;
    }
  }
  applyCursorEdits(b, edits, finish, preflight, pin);
}
function fenceNewlines(view: EdBuffer, owner: EdBuffer, bounds: EdFenceBody, pos: number, ins: string) {
  if (!ins.includes('\n')) return ins;
  const end = eol(view.rope, pos);
  const crlf = end < view.rope.length ? view.rope.charCodeAt(end - 1) === 13 :
    bounds.terminator === '\r\n' || (!bounds.terminator && owner.excerpt!.source!.rope.charCodeAt(bounds.start - 2) === 13);
  return crlf ? ins.replace(/(?<!\r)\n/g, '\r\n') : ins;
}
/* The per-op entry the server and the editing primitives use: one change at POS of N characters into INS;
   the origin is the current one (Ed.withOrigin). Returns the removed text. */
function editText(b: EdBuffer, pos: number, n: number, ins: string) {
  const r = applyOps(b, [[pos, n, ins]]);
  return r.length ? r[0][1] : '';
}
/* Assigning b.text: change the differing middle only, as one edit. */
function setText(b: EdBuffer, v: string) {
  if (b.excerptList) refuseListWrite();
  const r = b.rope;
  if (r.flat === v) return;
  const old = r.toString();
  if (old === v) return;
  releaseRawExcerpts(b); // The caller replaced the whole text, not an identified source range.
  const { pre, suf } = diffSpan(old, v);
  applyOps(b, [[pre, old.length - suf - pre, v.slice(pre, v.length - suf)]], undefined, v);
}
/* Make B's text TEXT by changing only the lines that differ (Rope.diffLines), as one batch by ORIGIN, so
   point, the other windows' points and the markers on an unchanged line stay on it. Whole lines inserted at
   a line start would leave a before marker there (the mark, Evil's marks) on the first inserted line; it is
   moved past them to stay with the line it was on. Neither the read-only flag nor b.modified is touched:
   the caller (revert, a formatter) knows which it wants. LIMIT is the diff's work budget (tests only). */
function applyLineDiff(b: EdBuffer, text: string, origin?: string, limit?: number) {
  if (b.excerptList) refuseListWrite();
  const old = b.rope.toString();
  const ops = globalThis.Rope.diffLines(old, text, limit);
  if (!ops.length) return [];
  // A diff of two complete texts cannot distinguish deleting the first of two identical
  // hits from deleting the second. Its hunks preserve ordinary point, not identity.
  releaseRawExcerpts(b);
  const lift: [EdMarker | EdTempMarker, number][] = [];
  let shift = 0;
  for (const [pos, del, ins] of ops) {
    const p = pos - shift;
    if (!del && ins.charCodeAt(ins.length - 1) === 10 && (p === 0 || old.charCodeAt(p - 1) === 10))
      for (const m of b.markers) if (m.pos === p && (m as EdMarker).type !== 'after') lift.push([m, ins.length]);
    shift += ins.length - del;
  }
  const out = applyOps(b, ops, origin, ops.length === 1 ? text : undefined);
  for (const [m, n] of lift) if (m.pos !== null) m.pos += n;
  return out;
}

/* Install an already-built disk snapshot. The old deltas don't describe the new revision. */
function resetLocalText(b: EdBuffer, rope: Rope, beforeNotify?: () => void) {
  checkReplayWrite(b);
  if (b.excerptList) refuseListWrite();
  // An initial checked installation has no old projections to detach. Its
  // baseline observers must not see the buffer before the visit owns it.
  if (beforeNotify) checkedTransaction?.refuse('Cannot install a source inside a checked change hook');
  else releaseRawExcerpts(b);
  if (b.excerpt) denyExcerpt(b, 'Cannot install a text snapshot in a fence view');
  forgetBufferJumps(b);
  globalThis.EdPool?.release(b);
  b.rope = rope;
  b.restriction = undefined;
  b.textProperties = undefined;
  b.ver++;
  clearEditLog(b); clearUndo(b);
  b.pt = Math.min(b.pt, rope.length);
  for (const m of b.markers) if (m.pos !== null) m.pos = Math.min(m.pos, rope.length);
  if (b._ownerFolds || b.folds?.length) { b.folds = []; b._ownerFolds = undefined; b._foldVer = (b._foldVer || 0) + 1; }
  if (beforeNotify) beforeNotify();
  settlePoint(b);
  globalThis.EdCursors?.edited(b);
  hooks.edited?.(b, null);
  hooks.excerptChanged?.(b, null);
  scheduleRender();
}
function installDiskFile(b: EdBuffer, file: EdDecodedFile | EdLocalFileSnapshot, beforeNotify?: () => void) {
  if (b.excerptList) refuseListWrite();
  if (b.excerpt) denyExcerpt(b, 'Cannot install a file in a fence view');
  const format = 'rope' in file ? file.format : { encoding: file.encoding, bom: file.bom, eol: file.eol, binary: file.binary };
  b.readOnly = format.binary || (b.readOnly && !b.fileFormat?.binary);
  if (format.binary) b.mode = 'fundamental-mode';
  else if (b.fileFormat?.binary && b.file) b.mode = modeFor(b.file);
  b.fileFormat = format;
  resetLocalText(b, 'rope' in file ? file.rope : new globalThis.Rope(file.text), beforeNotify && (() => {
    markSaved(b);
    beforeNotify();
  }));
  if (!beforeNotify) markSaved(b);
}
/* Make B's text TEXT, as read from the disk, in one undo step of its own. False when a change hook made it another. */
function takeDiskText(b: EdBuffer, text: string) {
  flushPendingUndo(b);
  const before = snap(b), pin = b.pin;
  b.pin = Math.min(pin, before.ver);
  try {
    applyLineDiff(b, text, 'disk');
    recordUndo(b, before, false);
  } finally { b.pin = pin; }
  return b.rope.length === text.length && b.text === text;
}
/* Reload B from FILE, which undo takes back. Text that cannot be written in the format of FILE cannot come back, nor
   can a byte view: then the undo history goes, and the answer is true if there was one. */
function revertDiskFile(b: EdBuffer, file: EdDecodedFile | EdLocalFileSnapshot | { text: string }) {
  flushPendingUndo(b);
  const had = b.modified || !!(b as Buffer)._history?.tree, format = 'rope' in file ? file.format : 'encoding' in file ? file : null;
  if (format && !globalThis.EdFileCodec.canTake(b.rope.toString(), b.fileFormat, format))
    installDiskFile(b, file as EdDecodedFile | EdLocalFileSnapshot);
  else {
    releaseExcerpt(b); // its views too, even when the text is the same
    b.restriction = undefined;
    if (format) b.fileFormat = { encoding: format.encoding, bom: format.bom, eol: format.eol, binary: false };
    if (takeDiskText(b, 'rope' in file ? file.rope.toString() : file.text)) markSaved(b);
    else { invalidateSaved(b); b.modified = true; }
    scheduleRender();
  }
  return had && !(b as Buffer)._history?.tree;
}
const fileNotice = (b: EdBuffer) => b.fileFormat?.binary ? 'Binary file opened read-only (byte view)' : null;
/* Redisplay in the next frame, once for any number of changes. */
let renderQueued = false, pendingRender: 'full' | 'jobs' | undefined;
function scheduleRender() { pendingRender = 'full'; scheduleJobRender(); }
function scheduleJobRender() {
  if (!E.frames.length) return;
  pendingRender ??= 'jobs';
  if (renderQueued) return;
  renderQueued = true;
  host.nextFrame(() => {
    renderQueued = false;
    const pending = pendingRender; pendingRender = undefined;
    if (pending === 'full') frameRender(); else if (pending === 'jobs') renderJobFrames();
  });
}
/* The span changed since version OLD: { pre, suf } lengths of the untouched prefix and suffix, or null
   when the log no longer reaches back that far. */
function spanOf(b: EdBuffer, old: number) {
  const log = b.log;
  let pre = Infinity, suf = Infinity, k = log.length - 1;
  for (; k >= 0 && log[k].v > old; k--) {
    const e = log[k];
    if (e.pos < pre) pre = e.pos;
    const s = e.len - e.pos - e.ins.length; if (s < suf) suf = s;
  }
  if (k < 0 && (!log.length || log[0].v !== old + 1)) return old === b.ver ? { pre: b.rope.length, suf: 0 } : null;
  if (pre === Infinity) return { pre: b.rope.length, suf: 0 };
  return { pre, suf };
}
/* Whether the text differs from what it was at version VER (an edit undone by another is no change). */
function changedSince(b: EdBuffer, ver: number) {
  if (ver === b.ver) return false;
  const log = b.log;
  const latest = log[log.length - 1];
  if (b.ver === ver + 1 && latest?.v === b.ver) return latest.del !== latest.ins;
  let k = log.length - 1, pre = Infinity, suf = Infinity, n = 0;
  for (; k >= 0 && log[k].v > ver; k--, n++) { const e = log[k]; if (e.pos < pre) pre = e.pos; const s = e.len - e.pos - e.ins.length; if (s < suf) suf = s; }
  if (k < 0 && (!log.length || log[0].v !== ver + 1)) return true;
  const len = b.rope.length;
  if (n > 64 || len - suf - pre > 1 << 20) return true;
  const now = b.rope.slice(pre, len - suf);
  let then = now;
  for (let j = log.length - 1; j > k; j--) { const e = log[j], a = e.pos - pre; then = then.slice(0, a) + e.del + then.slice(a + e.ins.length); }
  return then !== now;
}
function checkRestriction(b: EdBuffer, s: number, e: number) {
  const q = b.restriction;
  if (q && (s < q.s || e > q.e)) {
    if (b.excerptList) denyList(b, 'Edit would leave the narrowed excerpt list');
    if (b.excerpt) denyExcerpt(b, 'Edit would leave the narrowed fence body');
    const display = listLanguageDisplay(b);
    if (display) denyList(display, 'Edit would leave the accessible excerpt range');
    signal('args-out-of-range', 'Outside the narrowed buffer');
  }
}
const clampPoint = (b: EdBuffer, p: number) => Math.max(b.restriction?.s ?? 0, Math.min(b.restriction?.e ?? b.rope.length, p));
function restrictBuffer(b: EdBuffer, s?: number, e?: number) {
  checkedTransaction?.coordinates(b);
  if (b.excerptList && readableListDraft(b)) denyList(b, 'Cannot change list narrowing in a pending edit');
  if (b.excerpt) {
    if (s !== undefined && e !== undefined &&
        (!Number.isSafeInteger(s) || !Number.isSafeInteger(e) || s < 0 || s > e || e > b.rope.length))
      denyExcerpt(b, 'Restriction would leave the fence body');
    if (!excerptBounds(b)) hiddenExcerptRestriction.delete(b);
  }
  if (b.restriction || s !== undefined && e !== undefined) restrictionEpochs.set(b, (restrictionEpochs.get(b) ?? 0) + 1);
  b.restriction = s === undefined || e === undefined ? undefined : { s, e };
  hooks.documentBaselineChanged?.(b);
  if (b.excerptList?.tangle && selWin()?.buffer === b) invalidateInputTarget();
  b.pt = clampPoint(b, b.pt);
  for (const w of allWindows()) if (w.buffer === b) { w.pt = clampPoint(b, w.pt); w.start = clampPoint(b, w.start); }
  const notify = () => {
    if (!b.excerpt) hooks.excerptChanged?.(b, null);
    frameEvent('restriction', E.frame, b);
  };
  if (checkedTransaction) checkedTransaction.effects.push(notify); else notify();
  scheduleRender();
}
function insertText(b: EdBuffer, s: string) {
  if (!s) return;
  checkRO(b);
  checkRestriction(b, b.pt, b.pt);
  editText(b, b.pt, 0, s);
  b.modified = true;
}
function deleteText(b: EdBuffer, s: number, e: number) {
  if (s > e) [s, e] = [e, s];
  if (b.excerpt || b.excerptList || rawLanguageBuffers.has(b)) return editText(b, s, e - s, '');
  s = Math.max(0, s); e = Math.min(b.rope.length, e);
  if (s === e) return '';
  checkRO(b);
  checkRestriction(b, s, e);
  const gone = editText(b, s, e - s, '');
  b.modified = true;
  return gone;
}
/* Replace [s, e) with str as one edit, keeping point relative to the end of the text when it was after e. A
   read-only buffer refuses before point moves. */
function replaceText(b: EdBuffer, s: number, e: number, str: string) {
  if (s !== e || str) checkRO(b);
  checkRestriction(b, s, e);
  const pt = b.pt;
  if (b.excerpt || b.excerptList || rawLanguageBuffers.has(b)) editText(b, s, e - s, str);
  else { b.pt = s; deleteText(b, s, e); b.pt = s; insertText(b, str); }
  b.pt = pt >= e ? pt - (e - s) + str.length : Math.min(pt, s + str.length);
}

function shiftExcerptStarts(b: EdBuffer, pos: number, del: number, ins: number) {
  const shift = globalThis.EdOT.shiftMarker;
  if (b.lastStart !== undefined) b.lastStart = shift(b.lastStart, 'before', pos, del, ins);
  for (const w of allWindows()) if (w.buffer === b) w.start = shift(w.start, 'before', pos, del, ins);
}
function excerptReplayStep(b: EdBuffer, entry: EdLogEntry, undo: boolean, token: number): EcExcerptReplay {
  const projection = excerptProjections.get(entry);
  const back = excerptMarkerMoves.get(entry)?.get(b)?.[undo ? 0 : 1];
  if (projection?.token !== token) return { entry, undo, back };
  const { before, after } = projection;
  return { entry, undo, back, from: undo ? after : before, to: undo ? before : after };
}
function rememberExcerptMarkers(b: EdBuffer, { entry, undo, lost }: EcExcerptReplay) {
  let views = excerptMarkerMoves.get(entry), directions = views?.get(b);
  if (!directions) {
    if (!lost) return;
    if (!views) excerptMarkerMoves.set(entry, views = new WeakMap());
    views.set(b, directions = []);
  }
  directions[undo ? 1 : 0] = lost;
}
function excerptReplaySteps(b: EdBuffer, source: EdBuffer, token: number, ops: EdAppliedOp[]) {
  const replay = excerptReplayBatches.get(ops), log = source.log, first = log.length - ops.length;
  if (!replay && (first < 0 || log[first]?.v !== source.ver - ops.length + 1)) return;
  return ops.map(([pos, del, ins], i) => {
    const step = excerptReplayStep(b, replay?.[i].entry ?? log[first + i], replay?.[i].undo ?? false, token);
    if (pos + del.length <= token) token += ins.length - del.length;
    return step;
  });
}
/* Carry view-local anchors through physical edits, then clip away structural
   gaps. The command's own pane has already followed the logical splices. */
function projectExcerptPosition(old: EdTextViewRange | null, next: EdTextViewRange | null, ops: EdAppliedOp[] | null,
    p: number, bias: 'before' | 'after', marker?: EdMarker | EdTempMarker, replay?: EcExcerptReplay[]) {
  if (!next) return 0;
  if (old && ops) {
    p = excerptPhysical(old, Math.max(0, Math.min(p, excerptLength(old))));
    const binding = marker instanceof Marker ? marker.binding : undefined;
    for (let i = 0; i < ops.length; i++) {
      const [pos, del, ins] = ops[i], step = replay?.[i];
      const from = step?.from?.[0] ?? pos, to = step?.from?.[1] ?? pos + del.length;
      const dead = !!marker?.dead, back = marker && step?.back?.get(marker);
      const restore = back && p === back[2] && binding === back[3] ? back : undefined;
      let q: number;
      if (restore) {
        q = restore[0];
        marker!.dead = restore[1];
      } else {
        if (marker && p >= from && p < to) marker.dead = true;
        const logical = step?.to;
        q = logical && p >= from && p <= to
          ? bias === 'after' || p === to && to > from ? logical[1] : logical[0]
          : globalThis.EdOT.shiftMarker(p, bias, pos, del.length, ins.length);
      }
      if (marker && step && (restore || to > from && p >= from && p <= to))
        (step.lost ??= new WeakMap()).set(marker, [p, dead, q, binding]);
      p = q;
    }
    return excerptLogical(next, p, true)!;
  }
  return Math.max(0, Math.min(p, excerptLength(next)));
}
function rebaseExcerptCoordinates(b: EdBuffer, old: EdTextViewRange | null, next: EdTextViewRange | null,
    ops: EdAppliedOp[] | null, replay?: EcExcerptReplay[]) {
  const length = next ? excerptLength(next) : 0;
  const map = (p: number, bias: 'before' | 'after', marker?: EdMarker | EdTempMarker) =>
    projectExcerptPosition(old, next, ops, p, bias, marker, replay);
  const q = b.restriction;
  // Keep view-local narrowing dormant while a source restriction masks the whole view.
  if (q && next) { q.s = map(q.s, 'before'); q.e = map(q.e, 'after'); }
  const visible = (p: number, bias: 'before' | 'after') => next
    ? Math.max(q?.s ?? 0, Math.min(q?.e ?? length, map(p, bias))) : 0;
  b.pt = visible(b.pt, 'after');
  if (b.lastStart !== undefined) b.lastStart = visible(b.lastStart, 'before');
  for (const w of allWindows()) if (w.buffer === b) { w.pt = visible(w.pt, 'after'); w.start = visible(w.start, 'before'); }
  for (const m of b.markers) if (m.pos !== null) m.pos = map(m.pos, (m as EdMarker).type ?? 'before', m);
  if (b.textProperties) {
    for (const [name, spans] of b.textProperties) {
      let n = 0;
      for (const span of spans) {
        span.s = map(span.s, 'after'); span.e = map(span.e, 'before');
        if (span.s < span.e) spans[n++] = span;
      }
      spans.length = n;
      if (!n) b.textProperties.delete(name);
    }
  }
}
const hiddenExcerptRestriction = new WeakMap<EdBuffer, { s: number; e: number }>();
function syncExcerpt(b: EdBuffer, old: EdTextViewRange | null, next: EdTextViewRange | null, ops: EdAppliedOp[] | null,
    token?: number) {
  const c = excerptCommands.get(b);
  const committedHere = c?.committing;
  if (committedHere) c!.committing = false;
  else if (c) { c.failed = true; discardExcerptDraft(c); }
  if (!next && b.restriction) {
    hiddenExcerptRestriction.set(b, b.restriction);
    b.restriction = undefined;
  } else if (next && !old) {
    b.restriction = hiddenExcerptRestriction.get(b);
    hiddenExcerptRestriction.delete(b);
  }
  let touched = false;
  if (old && next && ops) {
    let { start, end } = old;
    for (const [pos, del, ins] of ops) {
      if (del !== ins && pos <= end && pos + del.length >= start) touched = true;
      if (touched) break;
      start = globalThis.EdOT.shiftMarker(start, 'before', pos, del.length, ins.length);
      end = globalThis.EdOT.shiftMarker(end, 'after', pos, del.length, ins.length);
    }
    if (!touched && old.projection === next.projection && end - start === next.end - next.start) return;
  }
  // The initiating pane has already staged the logical changes, but not
  // the synchronous source-hook suffix. Rebase that suffix exactly once.
  const staged = committedHere && c?.stagedCoordinates;
  if (staged && ops && ops.length > staged.ops.length) {
    old = staged.body; ops = ops.slice(staged.ops.length);
  } else if (committedHere) ops = null;
  if (!committedHere || ops) {
    const replay = touched && ops && token !== undefined ? excerptReplaySteps(b, b.excerpt!.source!, token, ops) : undefined;
    rebaseExcerptCoordinates(b, old, next, ops, replay);
    if (replay) for (const step of replay) rememberExcerptMarkers(b, step);
  }
  b.ver++;
  if (committedHere && c?.name === intern('indent-for-tab-command') && b._tab?.ver === b.ver - 1) b._tab.ver = b.ver;
  clearEditLog(b);
  invalidateExcerptSyntax(b);
  globalThis.EdCursors?.edited(b);
}
/* Line and column helpers take a string or a rope (the rope has the String read methods). */
const bol = (t: EdPhysicalText, p: number) => p <= 0 ? 0 : t.lastIndexOf('\n', p - 1) + 1;
const eol = (t: EdPhysicalText, p: number) => { const k = t.indexOf('\n', p); return k < 0 ? t.length : k; };
/* Compose sequential splice coordinates into disjoint dirty spans. The gaps
   are byte-identical in both revisions, even after edits inside an insertion. */
function textChanges(edits: readonly (EdLogEntry | EdAppliedOp)[], first = 0): EdChangedSpan[] {
  const spans: EdChangedSpan[] = [];
  for (let k = first; k < edits.length; k++) {
    const edit = edits[k], [pos, del, ins] = Array.isArray(edit) ? edit : [edit.pos, edit.del, edit.ins];
    if (del !== ins) appendTextChange(spans, pos, del.length, ins.length);
  }
  return spans;
}
function appendTextChange(spans: EdChangedSpan[], pos: number, removed: number, inserted: number) {
  const stop = pos + removed, shift = inserted - removed;
  let i = 0;
  while (i < spans.length && spans[i].end < pos) i++;
  let j = i;
  while (j < spans.length && spans[j].start <= stop) j++;
  const prev = spans[i - 1], last = spans[j - 1];
  const start = i < j ? Math.min(pos, spans[i].start) : pos;
  const end = i < j ? Math.max(stop, last.end) : stop;
  spans.splice(i, j - i, { start, end: end + shift,
    oldStart: start - (prev ? prev.end - prev.oldEnd : 0), oldEnd: end - (last ? last.end - last.oldEnd : 0) });
  if (shift) for (let k = i + 1; k < spans.length; k++) {
    spans[k].start += shift;
    spans[k].end += shift;
  }
}
/* Include complete rows on both edges: a splice can split or join CRLF
   without containing the CR or LF that changes interpretation. */
function changedRows(r: EdPhysicalText, spans: EdChangedSpan[]) {
  const rows: EdChangedSpan[] = [];
  for (const s of spans) {
    const start = bol(r, s.start), end = eol(r, s.end) + 1;
    const last = rows.at(-1), oldEnd = end - s.end + s.oldEnd;
    if (last && start <= last.end) { last.end = end; last.oldEnd = oldEnd; }
    else rows.push({ start, end, oldStart: start - s.start + s.oldStart, oldEnd });
  }
  return rows;
}
/* The rope behind T: T itself, or the buffer whose cached whole text is T. */
function ropeOf(t: EdText) {
  if (typeof t !== 'string') return t;
  const c = E.current;
  if (c && c.rope.flat === t) return c.rope;
  if (E.sel && E.sel.buffer && E.sel.buffer.rope.flat === t) return E.sel.buffer.rope;
  for (const b of E.buffers) if (b.rope.flat === t) return b.rope;
  return null;
}
const lineNo = (t: EdText, p: number) => { const r = ropeOf(t); if (r) return r.lineOf(p); let n = 1; for (let k = t.indexOf('\n'); k >= 0 && k < p; k = t.indexOf('\n', k + 1)) n++; return n; };
function column(t: EdPhysicalText, p: number, from = bol(t, p), c = 0) {
  for (let k = from; k < p; k++) c = t.charCodeAt(k) === 9 ? (c + 8) & ~7 : c + 1;
  return c;
}
/* Position of COL on the line starting at LS (clamped to the line end). */
function posAtColumn(t: EdPhysicalText, ls: number, col: number) { const le = eol(t, ls); let c = 0, k = ls; while (k < le) { const w = t.charCodeAt(k) === 9 ? ((c + 8) & ~7) - c : 1; if (c + w > col) break; c += w; k++; } return k; }
/* Number of the last line that holds text: a final newline ends the last line rather than starting a new one. */
function lastLineStart(t: EdText) { return t.length && t.charCodeAt(t.length - 1) === 10 ? bol(t, t.length - 1) : bol(t, t.length); }
function lineStartOf(t: EdText, n: number) { const r = ropeOf(t); if (r) return r.lineStart(n); let p = 0; for (let k = 1; k < n; k++) { const q = t.indexOf('\n', p); if (q < 0) return p; p = q + 1; } return p; }
/* Line numbers and line starts come from the rope's newline counts, O(log n). */
function lineNoB(b: EdBuffer, p: number) { return b.rope.lineOf(p); }
function lineStartB(b: EdBuffer, n: number) { return b.rope.lineStart(Math.max(1, n)); }
function lineCountB(b: EdBuffer) { const r = b.rope, nl = r.newlines(); return r.length && r.charCodeAt(r.length - 1) === 10 ? nl : nl + 1; }
function lineIndex(b: EdBuffer) { const r = b.rope, out = [0]; for (let k = r.indexOf('\n'); k >= 0; k = r.indexOf('\n', k + 1)) out.push(k + 1); return out; }
function lexWholeLisp(b: EdBuffer, t: string, dia: string) {
  const classes = markDocstrings(t, lex(t, undefined, dia), 0, undefined, 0, dia);
  b._ldia = dia; b._lcb = b._lc = classes; b._ldb = b._ld = parenDepths(t, classes, 0, t.length, 0);
  b._lv = b.ver; b._llen = t.length;
  return classes;
}
/* Syntax classes and paren depths, cached per text version and updated incrementally: an edit
   re-lexes only from the top-level form (a paren in column 0, as Emacs assumes) before the change
   to the one after it, and the untouched classes on both sides are kept. The class and depth arrays
   are updated in place (with spare capacity), so an edit moves the tail instead of copying both. The lex
   is of the buffer's Lisp dialect (Scheme's in a buffer of none); a change of dialect lexes it all again. */
function lexOf(b: EdBuffer, soft?: boolean) {
  const dia = lispDialect(b) || 'scheme';
  if (b._ldia !== dia) { b._lc = null; b._ldia = dia; }
  if (b._lv === b.ver && b._lc) return b._lc;
  /* Redisplay (SOFT) does not wait for the lex of a big buffer when most of it must be lexed (the
     first time, or after a change of more than 1MB): the worker pool makes it and the text shows
     plain until then. A command that needs the classes lexes at once. */
  if (soft && b.rope.length > (1 << 19) && globalThis.EdPool && EdPool.ok) {
    if (b._lexBusy) return null;
    const sp = b._lc ? spanOf(b, b._lv!) : null;
    if ((!sp || b.rope.length - sp.suf - sp.pre > (1 << 20)) && EdPool.lexAsync(b)) return null;
  }
  const r = b.rope, n = r.length;
  const span = b._lc ? spanOf(b, b._lv!) : null;
  if (!span || Math.abs(n - b._llen!) > 100000) return lexWholeLisp(b, r.toString(), dia);
  /* _lc and _ld are views of length n on buffers with spare capacity (_lcb, _ldb), so reads past
     the end give undefined as they do on an exact-size array. */
  const oc = b._lcb as Uint8Array, od = b._ldb as Uint8Array, oldN = b._llen!, shift = n - oldN;
  /* Clean restart points: a column-0 paren the old lex saw as a real paren. */
  let s = span.pre;
  for (;;) { s = s === 0 ? 0 : r.lastIndexOf('\n(', s - 1) + 1; if (s <= 0) { s = 0; break; } if (oc[s] === C.PAR && oc[s - 1] !== C.STR && oc[s - 1] !== C.DOC) break; s--; }
  let e = n - span.suf;
  for (;;) { e = r.indexOf('\n(', e); if (e < 0) { e = n; break; } e++; if (oc[e - shift] === C.PAR) break; }
  const info: EcLexInfo = {};
  let mid = lex(r.slice(s, e), info, dia);
  if (info.dirty && e < n) { e = n; mid = lex(r.slice(s), info, dia); }
  const startDepth = s < n && r.charCodeAt(s) === 40 ? od[s] : 0;
  let cls = oc, d = od;
  if (cls.length < n) {
    const cap = n + (n >> 2) + 4096;
    cls = new Uint8Array(cap); cls.set(oc.subarray(0, s)); if (e < n) cls.set(oc.subarray(e - shift, oldN), e);
    d = new Uint8Array(cap); d.set(od.subarray(0, s)); if (e < n) d.set(od.subarray(e - shift, oldN), e);
  } else if (e < n && shift) { cls.copyWithin(e, e - shift, oldN); d.copyWithin(e, e - shift, oldN); }
  cls.set(mid, s);
  const base = Math.max(0, s - 1);
  markDocstrings(r.slice(base, Math.min(n, e + 65536)), cls, Math.max(0, s - 1), e, base, dia);
  d.fill(0, s, e);
  const end = parenDepths(r, cls, s, e, startDepth, d) as number;
  if (e < n && ((end % 6) + 6) % 6 !== d[e]) parenDepths(r, cls, e, n, end, d);
  b._lcb = cls; b._ldb = d; b._lc = cls.subarray(0, n); b._ld = d.subarray(0, n); b._lv = b.ver; b._llen = n;
  return b._lc;
}
/* A lex made elsewhere (the worker pool) for version VER of B in dialect DIA: kept only while B is still read in it. */
function installLex(b: EdBuffer, ver: number, cls: Uint8Array | number[], d: unknown, dia: string) {
  if ((lispDialect(b) || 'scheme') !== dia) return;
  b._lcb = b._lc = cls; b._ldb = b._ld = d; b._lv = ver; b._llen = cls.length; b._ldia = dia;
}
/* Lengths of the common prefix and suffix of two texts (the suffix never overlaps the prefix). */
function diffSpan(a: string, b: string) {
  const n = Math.min(a.length, b.length);
  let pre = 0; while (pre < n && a.charCodeAt(pre) === b.charCodeAt(pre)) pre++;
  let suf = 0; while (suf < n - pre && a.charCodeAt(a.length - 1 - suf) === b.charCodeAt(b.length - 1 - suf)) suf++;
  return { pre, suf };
}
function parenDepths(t: EdText, cls: ArrayLike<number>, from: number, to: number, depth: number, d?: Uint8Array): number | Uint8Array {
  const ret = arguments.length > 5;
  d = d || new Uint8Array(t.length);
  for (let k = from; k < to; k++) if (cls[k] === C.PAR) { if (openAt(t, k)) { d[k] = ((depth % 6) + 6) % 6; depth++; } else { depth--; d[k] = ((depth % 6) + 6) % 6; } }
  return ret ? depth : d;
}

/* ---------- strings and comments outside Lisp: what % passes over (se-match-nonlisp) ---------- */
/* How a language writes its strings: each quote's opener and closer, whether a backslash escapes the next
   character (BS; NIX: Nix's '' string, where ''$ ''' and ''\ are its escapes), whether it ends at the end of its
   line (LINE: an unterminated one stops there instead of swallowing the file), and the opener of the code
   interpolated into it (INTERP, closed by the } matching it), which is code again, and the characters it does not
   open after (AFTER: Nix's '' after a name, which may end in ' as a' and a'' do). Longer openers first. A
   language's mode, or the nearest mode it derives from, picks its entry; other programming modes take "…" on
   one line. A quote goes over lines only where nothing else in the language holds it unpaired: Rust's char
   literals ('"') and raw strings (r#"…"#) and shell's here-documents and $'…' are not read, so their quotes are
   one-line ones, and a wrong guess there costs the rest of its line, not of the file. Not here either: Python's
   f-string {…} and shell's $(…) (string, not code), JavaScript's regexp literals, C++'s raw strings, C#'s
   verbatim strings. */
/* Match the first UTF-16 code unit of any delimiter, ignoring null/empty entries. */
function codeStops(parts: (string | null | undefined)[]) {
  const units = parts.map(s => s ? '\\u' + s.charCodeAt(0).toString(16).padStart(4, '0') : '');
  return new RegExp(`[${units.join('')}]`, 'g');
}
function nextCodeStop(t: string, stops: RegExp, from: number) {
  stops.lastIndex = from;
  return stops.test(t) ? stops.lastIndex - 1 : t.length;
}
type Quote = { open: string; close: string; esc: 'bs' | 'nix' | null; line: boolean; stops: RegExp; interp?: string; after?: RegExp };
const Q = (open: string, close: string, esc: Quote['esc'], line: boolean, interp?: string, after?: RegExp): Quote => ({
  open, close, esc, line, interp, after, stops: codeStops([close, interp, esc === 'bs' ? '\\' : esc === 'nix' ? "'" : null, line ? '\n' : null]),
});
const DQ_LINE = Q('"', '"', 'bs', true), SQ_LINE = Q("'", "'", 'bs', true);
const C_LIKE = [DQ_LINE, SQ_LINE];
const DEFAULT_QUOTES = [DQ_LINE];
const QUOTES: Record<string, Quote[]> = {
  'python-mode': [Q('"""', '"""', 'bs', false), Q("'''", "'''", 'bs', false), DQ_LINE, SQ_LINE],
  'js-mode': [DQ_LINE, SQ_LINE, Q('`', '`', 'bs', false, '${')],
  'typescript-mode': [DQ_LINE, SQ_LINE, Q('`', '`', 'bs', false, '${')],
  'tsx-mode': [DQ_LINE, SQ_LINE, Q('`', '`', 'bs', false, '${')],
  'nix-mode': [Q("''", "''", 'nix', false, '${', /[A-Za-z0-9_'-]/),Q('"', '"', 'bs', false, '${')],
  'c-mode': C_LIKE, 'c++-mode': C_LIKE, 'java-mode': C_LIKE, 'csharp-mode': C_LIKE,
  'go-mode': [DQ_LINE, SQ_LINE, Q('`', '`', null, false)],
  'sh-mode': [Q("'", "'", null, true), DQ_LINE],
};
const CODE_LEX_STRIDE = 1024;
/* The classes of text T for a language with QUOTES and comments LINE (a line comment's opener) and OPEN..CLOSE
   (a block comment's), each null where it has none: C.STR in a string (its quotes, and an interpolation's ${ and
   }), C.CMT in a comment, C.PLAIN in code, an interpolation's code too. In SHELL a # opens a comment only where it
   does not follow $, { or a word character ($#, ${#a} and a#b are code); elsewhere every # in code does. */
function codeLex(t: string, quotes: Quote[], line: string | null, open: string | null, close: string | null, shell: boolean,
                 old: EdBuffer['_codeLex'], span: { pre: number; suf: number } | null) {
  const n = t.length, cls = new Uint8Array(n), clean = [0];
  let i = 0, lastClean = 0, tail = 0, shift = 0, reuseAt = Infinity;
  if (old && span) {
    // Restart before any token whose lookahead could reach the edit (including Nix's three-unit escapes).
    let lookahead = Math.max(3, line?.length ?? 0, open?.length ?? 0);
    for (const s of quotes) lookahead = Math.max(lookahead, s.open.length, s.close.length, s.interp?.length ?? 0);
    const left = span.pre - lookahead;
    for (let k = 1; k < old.clean.length && old.clean[k] <= left; k++) clean.push(old.clean[k]);
    i = lastClean = clean[clean.length - 1];
    if (i) cls.set(old.cls.subarray(0, i));
    // Past the edit, require one unchanged previous character too (shell # and Nix '').
    const right = old.cls.length - span.suf;
    tail = clean.length;
    while ((old.clean[tail] ?? Infinity) <= right) tail++;
    shift = n - old.cls.length;
    reuseAt = (old.clean[tail] ?? Infinity) + shift;
  }
  // Skip plain spans with a native string search instead of walking each character in JavaScript.
  const inCode = codeStops([line, open, '{', '}', ...quotes.map(o => o.open)]);
  /* The strings an interpolation is in, innermost last, each with the depth of { inside its code. */
  const frames: { q: Quote; depth: number }[] = [];
  let q: Quote | null = null;
  const lineAt = (k: number) => {
    if (!line || !t.startsWith(line, k)) return false;
    if (!shell || line !== '#' || k === 0) return true;
    return !/[$\{\p{L}\p{N}_]/u.test(t[k - 1]);
  };
  while (i < n) {
    if (q) {
      const s: Quote = q, j = nextCodeStop(t, s.stops, i);
      cls.fill(C.STR, i, j); i = j;
      if (i >= n) break;
      if (s.esc === 'bs' && t.charCodeAt(i) === 92) { cls.fill(C.STR, i, Math.min(n, i + 2)); i += 2; continue; }
      if (s.esc === 'nix' && t.startsWith("''", i) && (t[i + 2] === '$' || t[i + 2] === "'" || t[i + 2] === '\\')) { cls.fill(C.STR, i, Math.min(n, i + 3)); i += 3; continue; }
      if (s.interp && t.startsWith(s.interp, i)) { cls.fill(C.STR, i, i + s.interp.length); i += s.interp.length; frames.push({ q: s, depth: 0 }); q = null; continue; }
      if (t.startsWith(s.close, i)) { cls.fill(C.STR, i, i + s.close.length); i += s.close.length; q = null; continue; }
      if (s.line && t.charCodeAt(i) === 10) { q = null; continue; }
      cls[i++] = C.STR;
      continue;
    }
    const from = i;
    i = nextCodeStop(t, inCode, i);
    if (!frames.length) {
      // Between FROM and I we are in plain outer code, not in a quote, comment or interpolation.
      if (old && reuseAt <= i) {
        while (reuseAt < from) reuseAt = (old.clean[++tail] ?? Infinity) + shift;
        if (reuseAt <= i) {
          cls.set(old.cls.subarray(reuseAt - shift), reuseAt);
          for (; tail < old.clean.length; tail++) {
            const p = old.clean[tail] + shift;
            if (p - lastClean >= CODE_LEX_STRIDE) clean.push(lastClean = p);
          }
          break;
        }
      }
      if (i < n && i - lastClean >= CODE_LEX_STRIDE) clean.push(lastClean = i);
    }
    if (i >= n) break;
    const ch = t[i];
    if (lineAt(i)) { const e = t.indexOf('\n', i); const end = e < 0 ? n : e; cls.fill(C.CMT, i, end); i = end; continue; }
    if (open && close && t.startsWith(open, i)) { const e = t.indexOf(close, i + open.length); const end = e < 0 ? n : e + close.length; cls.fill(C.CMT, i, end); i = end; continue; }
    const f = frames.length ? frames[frames.length - 1] : null;
    if (f && ch === '{') f.depth++;
    else if (f && ch === '}') {
      if (f.depth === 0) { cls[i++] = C.STR; q = f.q; frames.pop(); continue; }
      f.depth--;
    } else {
      const s = quotes.find(o => t.startsWith(o.open, i) && !(o.after && i > 0 && o.after.test(t[i - 1])));
      if (s) { cls.fill(C.STR, i, i + s.open.length); i += s.open.length; q = s; continue; }
    }
    i++;
  }
  return { cls, clean };
}
/* The classes codeLex gives buffer B, a programming language's (MODE's QUOTES or the plain "…"), with its comment
   syntax LINE OPEN CLOSE: kept for B's version, with clean outer-code checkpoints to reuse unchanged classes after edits. */
function codeLexOf(b: EdBuffer, line: string | null, open: string | null, close: string | null) {
  const mode = modeChain(b.mode).find(m => Object.prototype.hasOwnProperty.call(QUOTES, m));
  const old = b._codeLex;
  const prev = old && old.mode === mode && old.line === line && old.open === open && old.close === close ? old : undefined;
  if (prev?.ver === b.ver) return prev.cls;
  const { cls, clean } = codeLex(b.rope.toString(), mode ? QUOTES[mode] : DEFAULT_QUOTES, line, open, close, mode === 'sh-mode',
    prev, prev ? spanOf(b, prev.ver) : null);
  b._codeLex = { ver: b.ver, mode, line, open, close, cls, clean };
  return cls;
}

/* ---------- Lisp lexer: syntax classes for highlighting and sexp motion ---------- */
const C = { PLAIN: 0, CMT: 1, STR: 2, PAR: 3, NUM: 4, KW: 5, FN: 6, CONST: 7, QUO: 8, DOC: 9 };
/* The words highlighted as keywords after an open paren, and those that define a name (the next token is
   highlighted as one, and a column-0 form that starts with one is a definition for consult-imenu), per dialect. */
const words = (s: string) => s.trim().split(/\s+/);
const LISP_DEFINERS: Record<string, string[]> = {
  scheme: words('define define-syntax define-macro define-record-type define-command evil-define-motion evil-define-operator evil-define-text-object evil-define-command'),
  elisp: words(`defun defmacro defsubst defvar defvar-local defconst defcustom defface defgroup defalias define-minor-mode
    define-derived-mode define-globalized-minor-mode cl-defun cl-defmacro cl-defsubst cl-defmethod cl-defgeneric cl-defstruct ert-deftest
    transient-define-prefix transient-define-suffix transient-define-infix transient-define-argument`),
  cl: words(`defun defmacro defvar defparameter defconstant defgeneric defmethod defclass defstruct deftype define-condition
    defpackage defsetf define-compiler-macro define-modify-macro define-setf-expander`),
  clojure: words('def defn defn- defmacro defmulti defmethod defonce defprotocol defrecord deftype definterface defstruct ns deftest'),
};
const LISP_KEYWORDS: Record<string, string[]> = {
  scheme: words(`define define-syntax define-macro define-record-type define-command define-values lambda let let* letrec letrec*
    named-lambda if when unless cond case and or not do while until dolist dotimes begin set! quote quasiquote syntax-rules
    parameterize guard dynamic-wind call/ec catch throw unwind-protect ignore-errors save-excursion with-current-buffer interactive
    let-values receive assert delay push! pop! inc! dec! when-let if-let and-let* -> ->> evil-define-motion evil-define-operator
    evil-define-text-object evil-define-key evil-ex-define-cmd define-key global-set-key`),
  elisp: words(`lambda let let* letrec if when unless cond and or not progn prog1 prog2 while dolist dotimes catch throw
    unwind-protect condition-case ignore-errors save-excursion save-restriction save-match-data with-current-buffer
    with-temp-buffer with-eval-after-load interactive pcase pcase-let pcase-dolist when-let when-let* if-let if-let* and-let*
    setq setq-local setq-default quote function require provide use-package cl-loop cl-case cl-flet cl-labels cl-letf
    declare`),
  cl: words(`lambda let let* flet labels macrolet symbol-macrolet if when unless cond case ecase ccase typecase etypecase and
    or not progn prog1 prog2 loop do do* dolist dotimes block return return-from catch throw unwind-protect handler-case
    handler-bind restart-case ignore-errors multiple-value-bind destructuring-bind setf setq declare declaim eval-when
    tagbody go in-package quote function the locally`),
  clojure: words(`fn fn* let letfn loop recur if if-not if-let if-some when when-not when-let when-some when-first cond condp case
    do doto doseq dotimes for while try catch finally throw quote var new set! binding -> ->> as-> some-> some->> cond->
    cond->> and or not comment reify proxy extend-type extend-protocol`),
};
for (const d in LISP_DEFINERS) LISP_KEYWORDS[d].push(...LISP_DEFINERS[d]);
/* With no prototype, so a dialect that is none of these (constructor, __proto__) finds nothing and lex reads Scheme. */
const KEYWORDS_OF: Record<string, Set<string>> = Object.create(null), DEFINERS_OF: Record<string, Set<string>> = Object.create(null);
for (const d in LISP_KEYWORDS) { KEYWORDS_OF[d] = new Set(LISP_KEYWORDS[d]); DEFINERS_OF[d] = new Set(LISP_DEFINERS[d]); }
const isWS = (c: string) => c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f';
const isDelim = (c: string | undefined) => c === undefined || isWS(c) || '()";\'`,[]'.includes(c);
/* Brackets are ( ) and [ ] (Emacs Lisp vectors, R7RS's other parentheses), and in Clojure { } too, one depth for
   every kind as in Emacs's scan-lists. A datum comment #; (#_ in Clojure) comments out the next datum: PEND holds the
   start and the depth of each one still waiting, and the first datum that ends at that depth (an atom, a string, a
   character literal, a list once closed) is classed CMT back to its #;, so #;#;a b comments out both, as R7RS reads
   it. A close bracket before any datum drops the #; waiting inside the list it closes. A #; whose datum the text ends
   inside (an open list) comments out the rest, as an unterminated string or #| does: the classes before an
   edit then never depend on a bracket after it, so lexOf can restart at a column-0 paren. A slice that ends
   with a #; still waiting is dirty, and lexOf lexes on to the end. A # prefix right before a bracket (#( #u8(
   #s(, Clojure's #{, #?( and #?@( ) belongs to the list's datum, as the reader takes #( whole, and is no datum of its
   own. Where Emacs reads it as a prefix too (a # alone, # being an expression prefix in its syntax tables, Clojure's
   #? and #?@, Emacs Lisp's #s) it is classed a quote prefix, so the sexp motions and the indenter take it with its
   list; #u8 and Common Lisp's #2A stay a sexp of their own to them, as to Emacs.
   The CMT fills are made at the end, latest first, each up to the lowest start filled so far, so a run of #; fills
   each character once. DIALECT (lispDialect's) changes what the reader takes: a character literal is #\c in Scheme
   and Common Lisp, ?c or ?\c in Emacs Lisp and \c in Clojure, the character after it whatever it is; in Clojure a
   comma is a blank, ~ unquotes and #"..." is a regexp, read as a string. */
function lex(t: string, info?: EcLexInfo, dialect = 'scheme') {
  const n = t.length, cls = new Uint8Array(n), pend: number[] = [], fills: number[] = [];
  const clj = dialect === 'clojure', el = dialect === 'elisp';
  const kws = KEYWORDS_OF[dialect] || KEYWORDS_OF.scheme, defs = DEFINERS_OF[dialect] || DEFINERS_OF.scheme;
  const delim = clj ? (c: string | undefined) => isDelim(c) || c === '{' || c === '}' : isDelim;
  if (info) info.dirty = false;
  let i = 0, quoted = false, afterParen = false, defName = false, depth = 0;
  const datum = () => {
    if (pend.length && pend[pend.length - 1] === depth) { pend.pop(); fills.push(pend.pop()!, i); quoted = false; defName = false; }
  };
  /* A character literal from I, its character starting at J: that character whatever it is, then a name (#\space,
     ?\C-a, \newline) on to the next delimiter when the character is not one. */
  const charLit = (j: number) => {
    if (j < n) { if (el && t[j] === '\\' && j + 1 < n) j++; if (!delim(t[j++])) while (j < n && !delim(t[j])) { if (el && t[j] === '\\') j++; j++; } }
    j = Math.min(j, n); cls.fill(C.NUM, i, j); i = j; quoted = false; afterParen = false; datum();
  };
  while (i < n) {
    const ch = t[i];
    if (ch === ';') { while (i < n && t[i] !== '\n') cls[i++] = C.CMT; continue; }
    if (ch === '"') {
      cls[i++] = C.STR;
      while (i < n && t[i] !== '"') { if (t[i] === '\\' && i + 1 < n) cls[i++] = C.STR; cls[i++] = C.STR; }
      if (i < n) cls[i++] = C.STR; else if (info) info.dirty = true;
      quoted = false; afterParen = false; datum(); continue;
    }
    if (ch === '(' || ch === '[' || (clj && ch === '{')) { if (ch === '(' && i > 0 && t[i - 1] === '\n') { quoted = false; defName = false; } cls[i++] = C.PAR; afterParen = ch === '('; depth++; continue; }
    if (ch === ')' || ch === ']' || (clj && ch === '}')) {
      cls[i++] = C.PAR; afterParen = false; depth--;
      while (pend.length && pend[pend.length - 1] > depth) pend.length -= 2;
      datum(); continue;
    }
    if (isWS(ch) || (clj && ch === ',')) { i++; continue; }
    if (ch === "'" || ch === '`' || ch === ',' || ch === '@' || (clj && ch === '~') || (ch === '#' && t[i + 1] === "'")) {
      cls[i++] = C.QUO; if (ch === '#') cls[i++] = C.QUO; quoted = ch !== ',' && ch !== '@' && ch !== '~'; afterParen = false; continue;
    }
    if (clj ? ch === '\\' : el ? ch === '?' : ch === '#' && t[i + 1] === '\\') { charLit(i + (clj || el ? 1 : 2)); continue; }
    if (clj && ch === '#' && t[i + 1] === '"') { cls[i++] = C.QUO; afterParen = false; continue; }
    if (ch === '#' && t[i + 1] === (clj ? '_' : ';')) { cls[i] = cls[i + 1] = C.CMT; pend.push(i, depth); i += 2; continue; }
    if (ch === '#' && (t[i + 1] === 't' || t[i + 1] === 'f') && delim(t[i + 2])) { cls[i++] = C.CONST; cls[i++] = C.CONST; afterParen = false; datum(); continue; }
    if (ch === '#' && t[i + 1] === ':') { let j = i + 2; while (j < n && !delim(t[j])) j++; for (let m = i; m < j; m++) cls[m] = C.CONST; i = j; afterParen = false; datum(); continue; }
    if (ch === '#' && t[i + 1] === '|') { let j = t.indexOf('|#', i + 2); if (j < 0 && info) info.dirty = true; j = j < 0 ? n : j + 2; for (let m = i; m < j; m++) cls[m] = C.CMT; i = j; continue; }
    let j = i; while (j < n && !delim(t[j])) { if (t[j] === '\\') j++; j++; }
    if (j === i) { i++; continue; }
    const tok = t.slice(i, j);
    let k = C.PLAIN;
    if (defName && clj && tok[0] === '^') k = C.CONST;
    else if (defName) { k = C.FN; defName = false; }
    else if (quoted || tok[0] === ':' || tok[tok.length - 1] === ':' || tok === '#t' || tok === '#f') k = C.CONST;
    else if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(tok)) k = C.NUM;
    else if (afterParen && kws.has(tok)) { k = C.KW; defName = defs.has(tok); }
    const end = Math.min(j, n), list = tok[0] === '#' && (t[end] === '(' || t[end] === '[' || (clj && t[end] === '{'));
    cls.fill(list && (tok === '#' || (clj && (tok === '#?' || tok === '#?@')) || (el && tok === '#s')) ? C.QUO : k, i, end);
    i = end; afterParen = false;
    if (list) continue;
    quoted = false; datum();
  }
  if (pend.length) { fills.push(pend[0], n); if (info) info.dirty = true; }
  for (let f = fills.length - 2, low = n; f >= 0; f -= 2) if (fills[f] < low) { cls.fill(C.CMT, fills[f], Math.min(fills[f + 1], low)); low = fills[f]; }
  return cls;
}
/* Docstrings: a string that directly follows the argument list of a defun/defmacro, (define (f x) "doc" ...) in
   Scheme, (defun f (x) "doc" ...) in Emacs and Common Lisp, and in Clojure the one after the name, (defn f "doc" [x]).
   T may be a piece of the text that starts at BASE; FROM and TO are positions in the whole text. */
function markDocstrings(t: string, cls: Uint8Array, from?: number, to?: number, base?: number, dialect = 'scheme') {
  base = base || 0;
  const view = base ? cls.subarray(base) : cls;
  const res: Record<string, RegExp> = {
    scheme: /\((?:define|define-command|evil-define-(?:motion|operator|text-object|command))\s+\(/g,
    elisp: /\((?:defun|defmacro|defsubst|cl-defun|cl-defmacro|cl-defsubst|cl-defgeneric)\s+[^\s()";']+\s+\(/g,
    cl: /\((?:defun|defmacro|defgeneric|deftype|define-compiler-macro)\s+[^\s()";']+\s+\(/g,
    clojure: /\((?:defn-?|defmacro|defmulti|defprotocol)\s+(?:\^[^\s()[\]{}"]+\s+)*[^\s()[\]{}";^]+\s+(?=")/g,
  };
  const re = Object.prototype.hasOwnProperty.call(res, dialect) ? res[dialect] : res.scheme, after = dialect === 'clojure';
  let m: RegExpExecArray | null;
  re.lastIndex = from ? from - base : 0;
  while ((m = re.exec(t))) {
    if (to !== undefined && m.index + base >= to) break;
    let k = m.index + m[0].length;
    if (!after) {
      const open = k - 1;
      if (view[open] !== C.PAR) continue;
      const close = forwardSexp(t, view, open); if (close === null) continue;
      k = close; while (k < t.length && isWS(t[k])) k++;
    }
    if (t[k] === '"' && view[k] === C.STR) { const e = forwardSexp(t, view, k)!; for (let q = k; q < e; q++) view[q] = C.DOC; }
  }
  return cls;
}
/* The sexp scanners read characters with charAt, so they work on a string or on the buffer's rope. They read the
   kinds of bracket off the classes, ( [ { and ) ] } each classed as a bracket only in the dialects that have them,
   and a comma classed plain (Clojure's) as a blank. */
const inStr = (c: number) => c === C.STR || c === C.DOC;
const openAt = (t: EdText, k: number) => { const c = t.charCodeAt(k); return c === 40 || c === 91 || c === 123; };
const blankAt = (t: EdText, cls: ArrayLike<number>, k: number) => { const c = t.charAt(k); return isWS(c) || (c === ',' && cls[k] === C.PLAIN); };
const atomAt = (t: EdText, cls: ArrayLike<number>, k: number) => cls[k] === C.NUM || (!isDelim(t.charAt(k)) && cls[k] !== C.PAR);
const splitsDatum = (t: EdText, cls: ArrayLike<number>, p: number) =>
  (inStr(cls[p]) && inStr(cls[p - 1]) && t.charCodeAt(p) !== 34) ||
  cls[p - 1] === C.QUO || (cls[p - 1] !== C.CMT && cls[p] !== C.CMT && atomAt(t, cls, p) && atomAt(t, cls, p - 1));
function forwardSexp(t: EdText, cls: ArrayLike<number>, p: number, n = t.length, lo = 0) {
  for (;;) { while (p < n && blankAt(t, cls, p)) p++; if (p < n && cls[p] === C.CMT) { while (p < n && cls[p] === C.CMT) p++; continue; } break; }
  if (p === lo && lo > 0 && splitsDatum(t, cls, p)) return null;
  while (p < n && cls[p] === C.QUO) p++;
  if (p >= n) return null;
  const c = t.charAt(p);
  if (c === '"' && inStr(cls[p])) {
    let k = p + 1;
    while (k < n && t.charCodeAt(k) !== 34) { if (t.charCodeAt(k) === 92) k++; k++; }
    return k >= n && n < t.length ? null : Math.min(n, k + 1);
  }
  if (cls[p] === C.PAR) {
    if (!openAt(t, p)) return null;
    let d = 0;
    for (; p < n; p++) if (cls[p] === C.PAR) { if (openAt(t, p)) d++; else if (--d === 0) return p + 1; }
    return null;
  }
  /* An atom runs to a delimiter; a backslash takes the character after it in (Emacs Lisp's a\(b, Clojure's \( ). */
  while (p < n) {
    if (t.charCodeAt(p) === 92 && p + 1 < t.length && cls[p] !== C.CMT && cls[p + 1] !== C.PAR) p += 2;
    else if (atomAt(t, cls, p)) p++;
    else break;
  }
  return p > n || (p === n && n < t.length && atomAt(t, cls, n)) ? null : p;
}
function backwardSexp(t: EdText, cls: ArrayLike<number>, p: number, lo = 0, hi = t.length) {
  for (;;) { while (p > lo && blankAt(t, cls, p - 1)) p--; if (p > lo && cls[p - 1] === C.CMT) { while (p > lo && cls[p - 1] === C.CMT) p--; continue; } break; }
  if (p <= lo) return null;
  if (p === hi && hi < t.length && splitsDatum(t, cls, p)) return null;
  if (inStr(cls[p - 1])) { p--; while (p > lo && inStr(cls[p - 1])) p--; }
  else if (cls[p - 1] === C.PAR && openAt(t, p - 1)) return null;
  else if (cls[p - 1] === C.PAR) {
    let d = 0;
    for (p = p - 1; p >= lo; p--) if (cls[p] === C.PAR) { if (!openAt(t, p)) d++; else if (--d === 0) break; }
    if (p < lo) return null;
  } else {
    for (;;) {
      const k = p - 1;
      // An atom right after a comment (#| c |#k) starts after it: the comment's last characters are no delimiters.
      if (k < lo || cls[k] === C.CMT) break;
      if (atomAt(t, cls, k)) { p--; continue; }
      let j = k; while (j > lo && t.charCodeAt(j - 1) === 92 && cls[j - 1] !== C.CMT) j--;
      if (cls[k] !== C.PAR && (k - j) % 2 === 1) { p = k - 1; continue; }
      break;
    }
  }
  while (p > lo && cls[p - 1] === C.QUO) p--;
  if (p === lo && lo > 0 && splitsDatum(t, cls, p)) return null;
  return p;
}
function upList(t: EdText, cls: ArrayLike<number>, p: number, lo = 0) { let d = 0; for (let k = p - 1; k >= lo; k--) if (cls[k] === C.PAR) { if (!openAt(t, k)) d++; else if (d-- === 0) return k; } return null; }
function matchParen(t: EdText, cls: ArrayLike<number>, k: number) {
  if (openAt(t, k)) { const e = forwardSexp(t, cls, k); return e === null ? null : e - 1; }
  return backwardSexp(t, cls, k + 1);
}

/* ---------- Lisp brackets: where a position stands, and whether an edit keeps the brackets balanced ---------- */
const isOpen = (c: string) => c === '(' || c === '[' || c === '{';
/* The string that holds the character at K, as [START, END, CLOSED]: START its opening quote, END past its closing
   one (the text's end when it has none, CLOSED #f). A run of string classes can hold more than one string ("a""b"),
   so the run is read from its start, string by string, as the lexer reads it. */
function stringAt(t: EdText, cls: ArrayLike<number>, k: number): [number, number, boolean] | null {
  const n = t.length;
  if (k < 0 || k >= n || !inStr(cls[k])) return null;
  let s = k; while (s > 0 && inStr(cls[s - 1])) s--;
  while (s <= k) {
    let j = s + 1, closed = false;
    while (j < n) { const c = t.charCodeAt(j); if (c === 92) { j += 2; continue; } j++; if (c === 34) { closed = true; break; } }
    j = Math.min(j, n);
    if (k < j) return [s, j, closed];
    s = j;
  }
  return null;
}
/* Whether position P (between characters) is inside a string: after its opening quote, up to its closing one. */
function inStringAt(t: EdText, cls: ArrayLike<number>, p: number) { const r = stringAt(t, cls, p - 1); return !!r && (p < r[1] || !r[2]); }
/* Whether position P is inside a comment: a ; comment up to its line's end, a #| |# or a #; datum. */
function inCommentAt(t: EdText, cls: ArrayLike<number>, p: number) {
  const n = t.length;
  if (p <= 0 || cls[p - 1] !== C.CMT) return false;
  if (p < n && cls[p] === C.CMT) return true;
  if (p < n && t.charAt(p) !== '\n') return false;
  let s = p - 1; while (s > 0 && cls[s - 1] === C.CMT) s--;
  return t.charAt(s) === ';';
}
/* Whether the character at K is a backslash that escapes the one after it, in code or in a string: the run of
   backslashes it ends is odd, as the lexer pairs them (#\\( is the character \ before a real bracket). */
function escapingAt(t: EdText, cls: ArrayLike<number>, k: number) {
  if (k < 0 || k + 1 >= t.length || t.charCodeAt(k) !== 92 || cls[k] === C.CMT) return false;
  let j = k; while (j > 0 && t.charCodeAt(j - 1) === 92 && cls[j - 1] !== C.CMT) j--;
  return (k - j) % 2 === 0;
}
/* Forward out of the list around P: the position after its closing bracket, or null at top level. */
function upListForward(t: EdText, cls: ArrayLike<number>, p: number, n = t.length) {
  let d = 0;
  for (let k = p; k < n; k++) if (cls[k] === C.PAR) { if (isOpen(t.charAt(k))) d++; else if (d-- === 0) return k + 1; }
  return null;
}
/* Forward into the next list after P: the position after its opening bracket, or null when a closing bracket or
   the text's end comes first. */
function downList(t: EdText, cls: ArrayLike<number>, p: number, n = t.length) {
  for (let k = p; k < n; k++) if (cls[k] === C.PAR) return isOpen(t.charAt(k)) ? k + 1 : null;
  return null;
}
/* Backward into the list before P: the position before its closing bracket, or null when an opening bracket or the
   text's start comes first. */
function backwardDownList(t: EdText, cls: ArrayLike<number>, p: number, lo = 0) {
  for (let k = p - 1; k >= lo; k--) if (cls[k] === C.PAR) return isOpen(t.charAt(k)) ? null : k;
  return null;
}
/* The start of the next list after P, at P's depth, or null when the list around P closes first. */
function nextListStart(t: EdText, cls: ArrayLike<number>, p: number, n = t.length) {
  for (let k = p; k < n; k++) if (cls[k] === C.PAR) return isOpen(t.charAt(k)) ? k : null;
  return null;
}
/* The end of the last list before P, at P's depth, or null when the list around P opens first. */
function prevListEnd(t: EdText, cls: ArrayLike<number>, p: number, lo = 0) {
  for (let k = p - 1; k >= lo; k--) if (cls[k] === C.PAR) return isOpen(t.charAt(k)) ? null : k + 1;
  return null;
}
/* A top-level form starts with a bracket in column 0, as Emacs's open-paren-in-column-0 convention has it. */
const defunAt = (t: EdText, cls: ArrayLike<number>, ls: number) => ls < t.length && isOpen(t.charAt(ls)) && cls[ls] === C.PAR;
/* The line start of the last top-level form starting at or before P, or -1. */
function defunBefore(t: EdText, cls: ArrayLike<number>, p: number, lo = 0) {
  for (let ls = bol(t, Math.min(p, t.length)); ls >= lo; ls = bol(t, ls - 1)) {
    if (defunAt(t, cls, ls)) return ls;
    if (ls === 0) break;
  }
  return -1;
}
/* The line start of the first top-level form starting after P, or -1. */
function defunAfter(t: EdText, cls: ArrayLike<number>, p: number, n = t.length) {
  for (let ls = eol(t, p) + 1; ls < n; ls = eol(t, ls) + 1) if (defunAt(t, cls, ls)) return ls;
  return -1;
}
/* Use cached classes from the current logical buffer. A restriction bounds
   the walk without copying or re-lexing the slice, which could misread strings
   and comments at its edges. A fence view already has its own rope and lexing. */
function scanSyntax(b: EdBuffer, kind: 'sexp' | 'enclosing-list' | 'list-entry' | 'list' | 'defun-start', p: number, dir: 1 | -1) {
  const t = b.rope, lo = b.restriction?.s ?? 0, hi = b.restriction?.e ?? t.length;
  if (lo === hi || (dir < 0 && kind !== 'defun-start' && p <= lo) || (dir > 0 && p >= hi)) return null;
  const cls = lexOf(b)!;
  switch (kind) {
    case 'sexp': return dir > 0 ? forwardSexp(t, cls, p, hi, lo) : backwardSexp(t, cls, p, lo, hi);
    case 'enclosing-list': return dir > 0 ? upListForward(t, cls, p, hi) : upList(t, cls, p, lo);
    case 'list-entry': return dir > 0 ? downList(t, cls, p, hi) : backwardDownList(t, cls, p, lo);
    case 'list': {
      const edge = dir > 0 ? nextListStart(t, cls, p, hi) : prevListEnd(t, cls, p, lo);
      return edge === null ? null : dir > 0 ? forwardSexp(t, cls, edge, hi, lo) : backwardSexp(t, cls, edge, lo, hi);
    }
    case 'defun-start': {
      const edge = dir > 0 ? defunAfter(t, cls, p, hi) : defunBefore(t, cls, Math.min(p, hi - 1), lo);
      return edge < 0 ? null : edge;
    }
  }
}
/* Whether the Lisp text S is balanced: its brackets never close more than they opened and end closed, and no
   string, #| comment or #; datum runs on to its end. With CLOSED, S is a piece of a larger text that ends at a
   list's closing bracket, so that bracket must still be read as one: a ; comment open at the piece's end would run
   on past it, through the line's rest outside the piece. */
function balancedLisp(s: string, closed = false, dialect = 'scheme') {
  const info = { dirty: false }, cls = lex(s, info, dialect);
  let d = 0;
  for (let k = 0; k < s.length; k++) if (cls[k] === C.PAR) { if (isOpen(s[k])) d++; else if (--d < 0) return false; }
  return d === 0 && !info.dirty && (!closed || cls[s.length - 1] === C.PAR);
}
/* Whether S..E of the text T, whose classes are CLS (the buffer's own lex), is balanced, read off CLS with no lexing.
   S is where the lexer is in its first state (the text's start or a bracket classed as one); E is a bracket classed
   as one, the position after one, or the text's end. Before a bracket or after one nothing is left open; at the
   text's end only a string, a #| comment or a #; still waiting can be, so the last of those is lexed again. */
function balancedRange(t: EdText, cls: ArrayLike<number>, s: number, e: number, dialect = 'scheme') {
  let d = 0;
  for (let k = s; k < e; k++) if (cls[k] === C.PAR) { if (openAt(t, k)) d++; else if (--d < 0) return false; }
  if (d !== 0 || e < t.length) return d === 0;
  let k = e - 1; while (k >= s && isWS(t.charAt(k))) k--;
  if (k < s || (!inStr(cls[k]) && cls[k] !== C.CMT)) return true;
  if (inStr(cls[k])) { const r = stringAt(t, cls, k); return !!r && r[2] && k === r[1] - 1; }
  let c = k; while (c > s && cls[c - 1] === C.CMT) c--;
  return balancedLisp(t.slice(c, e), false, dialect);
}
/* The span of text an edit of FROM..TO is judged on, as [START, END], or null when that text was not balanced to
   begin with (a buffer being repaired, which is edited as typed). The span is first the text from the last line
   that starts with a bracket at or before FROM to the next one after TO, which is one top-level form or one entry of
   a list written in column 0. When that is not balanced, and the whole text is, the span is the innermost list
   around FROM that holds TO before its closing bracket, or at top level the whole text. Each is judged on the
   buffer's classes, with no lexing. */
function balanceSpan(t: EdText, cls: ArrayLike<number>, from: number, to: number, dialect = 'scheme'): [number, number] | null {
  const n = t.length, s = Math.max(0, defunBefore(t, cls, from)), a = defunAfter(t, cls, to), e = a < 0 ? n : a;
  if (balancedRange(t, cls, s, e, dialect)) return [s, e];
  if (!balancedRange(t, cls, 0, n, dialect)) return null;
  for (let o = upList(t, cls, from); o !== null; o = upList(t, cls, o)) {
    const z = forwardSexp(t, cls, o);
    if (z !== null && to < z) return [o, z];
  }
  return [0, n];
}
/* Whether replacing FROM..TO of the text T (classes CLS) with TEXT leaves the span SPAN (from balanceSpan)
   balanced. Only the text around the edit is lexed: from the bracket before FROM to the one after TO (or the span's
   ends), where the lexer is in its first state. The edit keeps the span balanced when that piece, lexed with TEXT
   in place, leaves nothing open, ends with the same bracket, changes the depth by as much as before and never goes
   lower than before: the text outside it then lexes as before, at the same depths. Anything else (a #; that takes
   the next datum, an edit refused) is judged on the whole span, lexed again; a span that ends at a list's closing
   bracket (the innermost list around the edit) must still end with that bracket, else a ; comment opened in the
   span runs on past it (typing ) between the # and ; of a #; datum: #); comments out the line's rest). */
function keepsBalance(t: EdText, cls: ArrayLike<number>, span: [number, number], from: number, to: number, text: string, dialect = 'scheme') {
  const [s, e] = span;
  let a = from; while (a > s && cls[a - 1] !== C.PAR) a--;
  let z = to; while (z < e && cls[z] !== C.PAR) z++;
  const bracket = z < e; if (bracket) z++;
  let d = 0, low = 0;
  for (let k = a; k < z; k++) if (cls[k] === C.PAR) { d += isOpen(t.charAt(k)) ? 1 : -1; low = Math.min(low, d); }
  const piece = t.slice(a, from) + text + t.slice(to, z), info = { dirty: false }, pc = lex(piece, info, dialect);
  let nd = 0, nlow = 0;
  for (let k = 0; k < piece.length; k++) if (pc[k] === C.PAR) { nd += isOpen(piece[k]) ? 1 : -1; nlow = Math.min(nlow, nd); }
  if (!info.dirty && nd === d && nlow >= low && (!bracket || pc[piece.length - 1] === C.PAR)) return true;
  return balancedLisp(t.slice(s, from) + text + t.slice(to, e), e < t.length && cls[e - 1] === C.PAR, dialect);
}

/* ---------- Lisp indentation ---------- */
/* Emacs's calculate-lisp-indent with scheme-mode's scheme-indent-function or emacs-lisp-mode's lisp-indent-function
   (Emacs 31). A form's method is how many of its arguments are distinguished (indented by 4 on lines of their own;
   the body after them by 2), or defun (the body by 2), or let (Scheme's: a named let has two). A head with no method
   lines its arguments up under the first one, or under the first sexp of the line before. SCHEME is scheme.el's table
   (with its MIT Scheme forms, on by default, but not the -components ones) and the forms Edwin's own Scheme defines,
   given the method of their Emacs Lisp namesakes; ELISP is the declare forms of the macros Emacs and the owner's
   configuration use. In Scheme a head of more than three characters that starts with def and has no method is a
   defun, as scheme-mode has it; Emacs Lisp no longer has that rule. SCHEME holds the defaults; Scheme's
   (put 'NAME 'scheme-indent-function METHOD) adds, replaces or (with #f) removes an entry, checked in
   editor-prims.ts, so a line still costs one Map read and no call into Scheme. */
type IndentMethod = number | 'defun' | 'let';
const SCHEME_INDENT = new Map<string, IndentMethod>(Object.entries<IndentMethod>({
  begin: 0, case: 1, delay: 0, do: 2, lambda: 1, let: 'let', 'let*': 1, letrec: 1, 'let-values': 1, 'let*-values': 1, 'and-let*': 1,
  sequence: 0, 'let-syntax': 1, 'letrec-syntax': 1, 'syntax-rules': 'defun', 'syntax-case': 2, 'with-syntax': 1, library: 1, 'eval-when': 1,
  'call-with-input-file': 1, 'call-with-port': 1, 'with-input-from-file': 1, 'with-input-from-port': 1, 'call-with-output-file': 1,
  'with-output-to-file': 1, 'with-output-to-port': 1, 'call-with-values': 1, 'dynamic-wind': 3, when: 1, unless: 1, 'letrec*': 1,
  parameterize: 1, 'define-values': 1, 'define-record-type': 1, 'define-library': 1, guard: 1, receive: 2, 'test-group': 1,
  'test-group-with-cleanup': 1, match: 1, 'match-lambda': 0, 'match-lambda*': 0, 'match-let': 'let', 'match-let*': 1, 'match-letrec': 1,
  'opt-lambda': 1, 'opt*-lambda': 1, 'let-optionals': 2, 'let-optionals*': 2, 'check-case': 1, 'fluid-let': 1, 'in-package': 1,
  'local-declare': 1, macro: 1, 'make-environment': 0, 'named-lambda': 1, 'using-syntax': 1, 'with-input-from-string': 1,
  'with-output-to-string': 0, 'with-values': 1, 'syntax-table-define': 2, 'list-transform-positive': 1, 'list-transform-negative': 1,
  'list-search-positive': 1, 'list-search-negative': 1,
  while: 1, dolist: 1, dotimes: 1, 'save-excursion': 0, 'with-current-buffer': 1, 'with-inhibit-read-only': 0, 'ignore-errors': 0,
  'with-mutex': 1, 'with-timeout': 1, 'on-server': 0, 'on-frames': 0, 'evil--bind': 1, 'evil-define-key': 'defun', 'evil-define-command': 'defun',
  'evil-define-motion': 'defun', 'evil-define-operator': 'defun', 'evil-define-text-object': 'defun' }));
const ELISP_INDENT: Record<string, IndentMethod> = {
  autoload: 'defun', progn: 0, defvar: 'defun', defalias: 'defun', defvaralias: 'defun', defconst: 'defun', prog1: 1, prog2: 2,
  'save-excursion': 0, 'save-restriction': 0, 'save-current-buffer': 0, 'save-match-data': 0, 'save-window-excursion': 0,
  let: 1, 'let*': 1, while: 1, if: 2, catch: 1, 'condition-case': 2, 'unwind-protect': 1, lambda: 'defun', defun: 2, defmacro: 2,
  defsubst: 2, defcustom: 'defun', defface: 'defun', defgroup: 'defun', 'defvar-local': 'defun', 'defvar-keymap': 1,
  'define-minor-mode': 'defun', 'define-derived-mode': 'defun', 'define-globalized-minor-mode': 'defun', 'define-advice': 2,
  'define-inline': 'defun', defclass: 'defun', when: 1, unless: 1, dolist: 1, dotimes: 1, 'dolist-with-progress-reporter': 2,
  'with-current-buffer': 1, 'with-temp-buffer': 0, 'with-temp-file': 1, 'with-output-to-string': 0, 'with-output-to-temp-buffer': 1,
  'with-eval-after-load': 1, 'eval-after-load': 1, 'eval-and-compile': 0, 'with-selected-window': 1, 'with-selected-frame': 1,
  'with-demoted-errors': 1, 'with-no-warnings': 0, 'with-suppressed-warnings': 1, 'with-silent-modifications': 0, 'with-syntax-table': 1,
  'with-temp-message': 1, 'with-timeout': 1, 'with-local-quit': 0, 'with-help-window': 1, 'with-memoization': 1, 'with-mutex': 1,
  'ignore-errors': 0, 'ignore-error': 1, 'handler-bind': 1, 'when-let': 1, 'when-let*': 1, 'if-let': 2, 'if-let*': 2, 'and-let*': 1,
  'while-let': 1, 'named-let': 2, letrec: 1, dlet: 1, 'let-alist': 1, pcase: 1, 'pcase-exhaustive': 1, 'pcase-let': 1, 'pcase-let*': 1,
  'pcase-dolist': 1, 'seq-doseq': 1, 'seq-let': 2, 'thread-first': 0, 'thread-last': 0, 'cl-defun': 2, 'cl-defmacro': 2, 'cl-defsubst': 2,
  'cl-defmethod': 'defun', 'cl-defgeneric': 2, 'cl-defstruct': 1, 'cl-flet': 1, 'cl-labels': 1, 'cl-macrolet': 1, 'cl-letf': 1,
  'cl-letf*': 1, 'cl-case': 1, 'cl-ecase': 1, 'cl-block': 1, 'cl-dolist': 1, 'cl-dotimes': 1, 'cl-destructuring-bind': 2,
  'cl-multiple-value-bind': 2, 'ert-deftest': 2, 'use-package': 'defun', 'evil-define-key': 'defun', 'evil-define-key*': 'defun',
  'evil-define-command': 'defun', 'evil-define-motion': 'defun', 'evil-define-operator': 'defun', 'evil-define-text-object': 'defun',
  'transient-define-prefix': 'defun', 'transient-define-suffix': 'defun', 'transient-define-infix': 'defun',
  'transient-define-argument': 'defun', 'general-def': 'defun', 'evil-with-state': 'defun' };
/* Common Lisp's forms as Emacs 31's lisp-mode indents them (common-lisp-indent-function, cl-indent.el), each spec
   reduced to its number of distinguished arguments: cl-indent puts each of those at +4 and the first body form at +2,
   and the rest under the line before. cond's spec, (&rest (&whole 2 &rest 1)), is 0 here: its first clause at +2 and
   the rest under the line before. ignore-errors has no spec of cl-indent's own: Emacs takes its Emacs Lisp indent
   property, 0. if's spec, (&rest nil), puts every argument under the line before, as no entry does. A head with no
   entry that starts with def is a defun (two: the name and the lambda list), one that starts with with-, without- or
   do- has one. CL_INNER names the forms whose subforms are defun-like in their turn: a local function of flet, labels
   and macrolet (in its first argument's list) and a clause of handler-case and restart-case (each argument after the
   first), each with one distinguished argument (its lambda list). CL_LAMBDA names the forms whose spec has &lambda,
   by the argument that is a lambda list (defmethod's comes after its qualifiers). CL_FIRST names the forms whose
   spec gives their first argument an offset of its own, not 4: unwind-protect's (5 &body), and (&whole 6 ...) or 6
   for multiple-value-bind's and defclass's first argument and the forms whose spec is theirs. CL_TAGS names the forms
   whose later arguments are a tagbody (lisp-indent-tagbody), by the index of the first and the offset of a statement:
   tagbody's from the first argument, prog's and prog*'s after the lambda list, each statement at +3; do's and do*'s
   after the end test (lisp-indent-do), each statement at +2; a tag, a line that starts with a symbol or word
   character, at +1 in all of them. */
const CL_INDENT: Record<string, number> = {
  block: 1, case: 1, ccase: 1, ecase: 1, typecase: 1, etypecase: 1, ctypecase: 1, catch: 1, cond: 0, defvar: 1,
  defconstant: 1, defparameter: 1, defclass: 2, 'define-condition': 2, 'define-modify-macro': 2, defsetf: 3, defun: 2,
  defgeneric: 2, defmethod: 2, 'define-setf-method': 2, 'define-setf-expander': 2, defmacro: 2, defsubst: 2, deftype: 2,
  defpackage: 1, defstruct: 1, 'destructuring-bind': 2, do: 2, 'do*': 2, dolist: 1, dotimes: 1, 'eval-when': 1, flet: 1,
  labels: 1, macrolet: 1, 'handler-case': 1, 'restart-case': 1, 'ignore-errors': 0, lambda: 1, let: 1, 'let*': 1,
  'handler-bind': 1, 'restart-bind': 1, 'symbol-macrolet': 1, locally: 1, ':method': 1, 'multiple-value-bind': 2,
  'multiple-value-call': 1, 'multiple-value-prog1': 1, 'multiple-value-setq': 1, 'pprint-logical-block': 1,
  'print-unreadable-object': 1, prog: 1, 'prog*': 1, prog1: 1, prog2: 2, progn: 0, progv: 2, return: 0, 'return-from': 1,
  throw: 1, unless: 1, 'unwind-protect': 1, when: 1, 'with-accessors': 2, 'with-condition-restarts': 2,
  'with-compilation-unit': 1, 'with-output-to-string': 1, 'with-slots': 2, 'with-standard-io-syntax': 0 };
const CL_INNER: Record<string, [depth: number, from: number, to: number]> = {
  flet: [2, 1, 1], labels: [2, 1, 1], macrolet: [2, 1, 1], 'handler-case': [1, 2, Infinity], 'restart-case': [1, 2, Infinity] };
const CL_LAMBDA: Record<string, number> = {
  defun: 2, defmacro: 2, defgeneric: 2, defsubst: 2, deftype: 2, 'define-setf-method': 2, 'define-setf-expander': 2,
  'define-modify-macro': 2, defsetf: 2, lambda: 1, ':method': 1, prog: 1, 'prog*': 1, 'with-compilation-unit': 1 };
const CL_FIRST: Record<string, number> = {
  'unwind-protect': 5, 'multiple-value-bind': 6, 'destructuring-bind': 6, 'with-slots': 6, 'with-accessors': 6,
  'with-condition-restarts': 6, defclass: 6, 'define-condition': 6 };
const CL_TAGS: Record<string, [from: number, statement: number]> = { tagbody: [1, 3], prog: [2, 3], 'prog*': [2, 3], do: [3, 2], 'do*': [3, 2] };
/* A tagbody tag: a line that starts with a symbol or word character, as lisp-mode's syntax table has them. */
const CL_TAG = /^[\p{L}\p{N}_\-+*/<>=!?$%&~^:@.]/u;
/* A lambda-list keyword, as cl-indent's lisp-indent-lambda-list-keywords-regexp (case folded, as Emacs searches):
   anywhere in a text, and at the start of one. */
const LAMBDA_WORD = '&(?:optional|rest|key|allow-other-keys|aux|whole|body|environment)(?:[ \\t]|$)';
const LAMBDA_KEY = new RegExp(LAMBDA_WORD, 'gim'), LAMBDA_LEAD = new RegExp('^' + LAMBDA_WORD, 'i');
/* Clojure's forms as clojure-mode 5.23 indents them (clojure-indent-function, its define-clojure-indent table in the
   legacy form its backtracking engine reads): N, N special arguments at +4 and the body at +2; defn, the body at +2;
   a list, a spec for each argument (the last for the rest), a nested list a spec for the forms inside that argument. */
type CljSpec = number | 'defn' | null | CljSpec[];
const CLJ_INDENT: Record<string, CljSpec> = {
  ns: 1, fn: 'defn', def: 'defn', defn: 'defn', 'bound-fn': 'defn', if: 1, 'if-not': 1, case: 1, cond: 0, condp: 2,
  'cond->': 1, 'cond->>': 1, when: 1, while: 1, 'when-not': 1, 'when-first': 1, do: 0, delay: 0, future: 0, comment: 0,
  doto: 1, locking: 1, proxy: [2, ['defn']], 'as->': 2, fdef: 1, reify: ['defn', ['defn']], deftype: [2, ['defn']],
  defrecord: [2, ['defn']], defprotocol: [1, ['defn']], definterface: [1, ['defn']], extend: 1, 'extend-protocol': [1, 'defn'],
  'extend-type': [1, 'defn'], specify: [1, 'defn'], 'specify!': [1, 'defn'], try: 0, catch: 2, finally: 0, let: 1,
  letfn: [1, [['defn']], null], binding: 1, loop: 1, for: 1, doseq: 1, dotimes: 1, 'when-let': 1, 'if-let': 1, 'when-some': 1,
  'if-some': 1, 'this-as': 1, defmethod: 'defn', testing: 1, deftest: 'defn', are: 2, 'use-fixtures': 'defn', async: 1,
  run: 'defn', 'run*': 'defn', fresh: 'defn', 'alt!': 0, 'alt!!': 0, go: 0, 'go-loop': 1, thread: 0 };
const own = <T,>(o: Record<string, T>, k: string) => Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined;
/* clojure--get-indent-method: NAME's spec, or that of its part after a / (str/join), or that of if, when, let or
   while for a name that goes on from one of them with a symbol character (if-let*, when-foo). */
function cljMethod(name: string): CljSpec | undefined {
  let m = own(CLJ_INDENT, name);
  if (m === undefined && name.includes('/')) m = own(CLJ_INDENT, name.slice(name.lastIndexOf('/') + 1));
  if (m === undefined) { const w = /^(if|when|let|while)[^\p{L}\p{N}]/u.exec(name); if (w) m = own(CLJ_INDENT, w[1]); }
  return m;
}
/* Whether the text from FROM to P on P's line is blanks only. */
function blankTo(t: EdText, from: number, p: number) { for (let k = from; k < p; k++) { const c = t.charAt(k); if (c !== ' ' && c !== '\t') return false; } return true; }
/* The first sexp that starts on P's line, before P: Emacs parses the line from its start, so it may be inside a
   list that line closes. A string the line starts inside is passed over. */
function firstSexpOnLine(t: EdText, cls: ArrayLike<number>, p: number) {
  let k = bol(t, p);
  if (k > 0 && inStr(cls[k - 1]) && inStr(cls[k])) while (k < p && inStr(cls[k])) k++;
  for (; k < p; k++) {
    const c = t.charAt(k);
    if (c === ' ' || c === '\t' || cls[k] === C.CMT || (cls[k] === C.PAR && !openAt(t, k))) continue;
    break;
  }
  return k;
}
/* The number of sexps from P that end before the line that starts at LS, counted up to MAX. */
function sexpsBefore(t: EdText, cls: ArrayLike<number>, p: number, ls: number, max: number) {
  let n = 0;
  while (n < max) { const e = forwardSexp(t, cls, p); if (e === null || e > ls || e <= p) break; n++; p = e; }
  return n;
}
/* The head of the list that opens at OPEN, as [START, END, NAME], NAME past its prefix characters (' ` , @ #),
   which Emacs passes over to read it, or null for an empty list. */
function listHead(t: EdText, cls: ArrayLike<number>, open: number): [number, number, string] | null {
  const fe = forwardSexp(t, cls, open + 1); if (fe === null) return null;
  const f = backwardSexp(t, cls, fe)!;
  let h = f; while (h < fe && (cls[h] === C.QUO || t.charAt(h) === '#')) h++;
  return [f, fe, t.slice(h, fe)];
}
interface LispIndentLayout {
  column(p: number): number;
  enclosing(p: number): number | null;
}
/* The column for the line that starts at LS in a Lisp text, or null to leave it: it starts in a string or a
   comment over lines (#| |#, a #; datum), or with ;;; (Emacs leaves those). DIALECT is the text's (lispDialect's):
   Scheme and Emacs Lisp as Emacs's calculate-lisp-indent with scheme-mode's scheme-indent-function or
   emacs-lisp-mode's lisp-indent-function, Common Lisp with lisp-mode's common-lisp-indent-function, Clojure with
   clojure-mode's clojure-indent-function. */
function lispIndentFor(t: EdText, cls: ArrayLike<number>, ls: number, dialect = 'scheme', layout?: LispIndentLayout) {
  if (ls > 0 && (inStr(cls[ls - 1]) || cls[ls - 1] === C.CMT) && (inStr(cls[ls]) || cls[ls] === C.CMT)) return null;
  let ie = ls; while (ie < t.length && (t.charAt(ie) === ' ' || t.charAt(ie) === '\t')) ie++;
  if (t.charAt(ie) === ';' && t.charAt(ie + 1) === ';' && t.charAt(ie + 2) === ';') return null;
  const enclosing = layout?.enclosing ?? ((p: number) => upList(t, cls, p));
  const col = layout?.column ?? ((p: number) => column(t, p));
  const open = enclosing(ls);
  if (open === null) return 0;
  const oc = col(open);
  /* The last whole sexp before the line; none: under the open paren's next character. */
  const last = backwardSexp(t, cls, ls);
  if (last === null || last <= open) return oc + 1;
  const fe = forwardSexp(t, cls, open + 1)!, f = backwardSexp(t, cls, fe)!;
  const fLine = last < eol(t, f) + 1;
  /* The head past its prefix characters (' ` , @ #), which Emacs passes over to read it. */
  let h = f; while (h < fe && (cls[h] === C.QUO || t.charAt(h) === '#')) h++;
  const fc = t.charAt(h);
  /* normal-indent: on the head's line under the first argument, but under the head when it is alone there or the
     open paren is followed by a blank; on later lines under the line before's first sexp. */
  let normal: number;
  if (!fLine) normal = col(firstSexpOnLine(t, cls, last));
  else if (f === last || /\s/.test(t.charAt(open + 1))) normal = col(f);
  else normal = col(backwardSexp(t, cls, forwardSexp(t, cls, fe)!)!);
  if (dialect === 'clojure') return cljIndentFor(t, cls, ls, open, oc, f, fe, normal, col, enclosing);
  /* The head is no symbol (a list, a vector, a string): under it, or under the line before's first sexp; in Common
     Lisp under it past its prefix (cl-indent puts the line after (#(a) at 2, after (#'(a) at 3), and the lists around
     may still decide (a lambda list that starts with a specialized parameter). */
  if (fc === '(' || fc === '[' || fc === '"') {
    const under = col(fLine ? (dialect === 'cl' ? h : f) : firstSexpOnLine(t, cls, last));
    return dialect === 'cl' ? clIndentFor(t, cls, ls, open, oc, under, col, enclosing) : under;
  }
  if (dialect === 'cl') return clIndentFor(t, cls, ls, open, oc, normal, col, enclosing);
  const head = t.slice(h, fe), elisp = dialect === 'elisp';
  let method: IndentMethod | undefined = elisp ? own(ELISP_INDENT, head) : SCHEME_INDENT.get(head);
  if (method === undefined && !elisp && head.length > 3 && head.startsWith('def')) method = 'defun';
  if (method === 'let') {
    let a = fe; while (t.charAt(a) === ' ' || t.charAt(a) === '\t') a++;
    method = /[-a-zA-Z0-9+*/?!@$%^&_:~]/.test(t.charAt(a)) ? 2 : 1;
  }
  let want: number | null = null;
  if (method === 'defun') { if (last < eol(t, open) + 1) want = oc + 2; }
  else if (typeof method === 'number') {
    /* The arguments that start before the line, counted up to one past the distinguished ones. */
    const n = sexpsBefore(t, cls, fe, ls, method + 1), count = method - n;
    if (count > 0) want = n <= 1 ? oc + 4 : normal;
    else if (count === 0 && (method === 0 || oc + 2 <= normal)) want = oc + 2;
    else want = normal;
  }
  if (want !== null) return want;
  /* A line that starts with a keyword goes under the keyword that starts the line before, as Emacs does. */
  if (t.charAt(ie) === ':') {
    let p = last;
    while (!blankTo(t, bol(t, p), p) && !blankTo(t, open + 1, p)) { const q = backwardSexp(t, cls, p); if (q === null || q <= open) break; p = q; }
    if (p > f && t.charAt(p) === ':') return col(p);
  }
  return normal;
}
/* common-lisp-indent-function, its specs reduced to CL_INDENT, CL_INNER, CL_LAMBDA, CL_FIRST and CL_TAGS. A line
   directly in a loop goes at +6 in an extended loop (one whose first argument starts with a keyword or a word
   character, or that has none) and at +1 in a simple one. Else, walking out from the list around the line (OPEN, at
   column OC) through up to three lists, the first that decides gives the column. A list quoted with ' or written #(
   holds data: its elements go under the first. A head of its own (its package prefix dropped, cl:when as when) with
   N distinguished arguments puts an argument at +4 (the first at CL_FIRST's offset where it has one) while there are
   no more than N before the line (the head counted), the first body form at +2 and the rest at NORMAL, or a line in
   the tagbody of a CL_TAGS head at its tag or statement offset; around an inner list it gives NORMAL, but for the subforms
   CL_INNER names, which are defun-like, and for a lambda list: the argument CL_LAMBDA names, or the first argument
   of a CL_INNER subform. A def head of no entry counts only if nothing around it decides. A method's qualifiers
   (defmethod foo :around ...), the atoms after its name, are distinguished arguments of their own. */
function clIndentFor(t: EdText, cls: ArrayLike<number>, ls: number, open: number, oc: number, normal: number,
  col: LispIndentLayout['column'], enclosing: LispIndentLayout['enclosing']) {
  const rule = (o: number, fe: number, method: number, first = 4) => {
    const n = 1 + sexpsBefore(t, cls, fe, ls, method + 1);
    return n <= method ? col(o) + (n === 1 ? first : 4) : n === method + 1 ? col(o) + 2 : normal;
  };
  /* lisp-indent-tagbody, for the line that is the Nth element of the list at O: a tag at +1, a statement at +STATEMENT. */
  const tagbody = (o: number, statement: number) => {
    let ie = ls; while (t.charAt(ie) === ' ' || t.charAt(ie) === '\t') ie++;
    return col(o) + (CL_TAG.test(t.slice(ie, ie + 1)) ? 1 : statement);
  };
  /* The index of the element of the list at O that starts at X, the head 0. */
  const index = (o: number, x: number) => {
    let k = 0; for (let p = o + 1, e = forwardSexp(t, cls, p); e !== null && e <= x; p = e, e = forwardSexp(t, cls, p)) k++;
    return k;
  };
  /* The number of qualifiers of the defmethod whose head ends at FE: the sexps after its name up to a list. */
  const qualifiers = (fe: number) => {
    let p = forwardSexp(t, cls, fe) ?? fe, k = 0;
    for (let e = forwardSexp(t, cls, p); e !== null && e > p && t.charAt(backwardSexp(t, cls, e)!) !== '('; e = forwardSexp(t, cls, p)) { k++; p = e; }
    return k;
  };
  /* lisp-indent-lambda-list, for the line in the lambda list at OPEN: one that starts with a lambda-list keyword
     goes under the first parameter, any other at the last keyword before it + 2, or under the first parameter. */
  const lambdaList = () => {
    let ie = ls; while (t.charAt(ie) === ' ' || t.charAt(ie) === '\t') ie++;
    if (LAMBDA_LEAD.test(t.slice(ie, eol(t, ie)))) return oc + 1;
    let margin = oc + 1;
    for (const m of t.slice(open, ls - 1).matchAll(LAMBDA_KEY)) margin = col(open + m.index) + 2;
    return margin;
  };
  let tentative: number | null = null, grand = open, child = open, o: number | null = open;
  for (let depth = 0; o !== null && depth < 3; depth++, grand = child, child = o, o = enclosing(o)) {
    const q = o > 0 ? t.charAt(o - 1) : '';
    if ((q === "'" && (o < 2 || t.charAt(o - 2) !== '#')) || q === '#') return oc + 1;
    const hd = listHead(t, cls, o);
    if (!hd || /^[(["]/.test(t.charAt(hd[0]))) continue;
    if (depth === 0 && hd[0] === o + 1 && t.slice(hd[0], hd[1]).toLowerCase() === 'loop') {
      const e2 = forwardSexp(t, cls, hd[1]);
      const extended = e2 === null || e2 <= hd[1] || /[:\p{L}\p{N}]/u.test(t.charAt(backwardSexp(t, cls, e2)!));
      return oc + (extended ? 6 : 1);
    }
    let name = hd[2].toLowerCase(); const colon = name.lastIndexOf(':');
    if (colon > 0) name = name.slice(colon + 1);
    let method = own(CL_INDENT, name);
    if (depth === 0) {
      if (method === undefined) {
        if (name.startsWith('def')) { tentative = rule(o, hd[1], 2); continue; }
        if (/^(with|without|do)-/.test(name)) method = 1;
      } else if (name === 'defmethod') method = 2 + qualifiers(hd[1]);
      const tags = own(CL_TAGS, name);
      if (tags && 1 + sexpsBefore(t, cls, hd[1], ls, tags[0]) >= tags[0]) return tagbody(o, tags[1]);
      if (method !== undefined) return rule(o, hd[1], method, own(CL_FIRST, name));
      continue;
    }
    if (method === undefined) continue;
    const k = index(o, child);
    if (depth === 1 && k === (name === 'defmethod' ? 2 + qualifiers(hd[1]) : own(CL_LAMBDA, name))) return lambdaList();
    const inner = own(CL_INNER, name);
    if (inner && k >= inner[1] && k <= inner[2]) {
      if (inner[0] === depth) { const ih = listHead(t, cls, open); return ih ? rule(open, ih[1], 1) : normal; }
      if (inner[0] + 1 === depth && index(child, grand) === 1) return lambdaList();
    }
    return tentative ?? normal;
  }
  return tentative ?? normal;
}
/* clojure-indent-function: a vector, a map, a set, a reader conditional (#?( #?@( ) or a list whose head is no
   symbol holds data, its elements under the first; else the head's spec, found by walking out through up to three
   lists around it (clojure--find-indent-spec-backtracking), decides: N puts the arguments up to the Nth at +4, the
   next at +2 and the rest at NORMAL; defn puts the body at +2. With no spec a head that starts with def (not
   default) or with-, after any namespace, takes the body at +2, and any other NORMAL. */
function cljIndentFor(t: EdText, cls: ArrayLike<number>, ls: number, open: number, oc: number, f: number, fe: number, normal: number,
  col: LispIndentLayout['column'], enclosing: LispIndentLayout['enclosing']) {
  const bracket = t.charAt(open);
  let q = open; while (q > 0 && t.charAt(q - 1) === '@') q--;
  const reader = q > 1 && t.charAt(q - 1) === '?' && t.charAt(q - 2) === '#';
  if (bracket === '[' || bracket === '{' || reader || f !== open + 1 || /[(["`~^@;\\,{]/.test(t.charAt(f))) return oc + 1;
  const name = t.slice(f, fe);
  let method = cljSpecAt(t, cls, open, name, 0, col, enclosing);
  if (Array.isArray(method)) method = method.length === 1 && typeof method[0] === 'number' ? method[0] : null;
  if (typeof method === 'number') {
    const pos = 1 + sexpsBefore(t, cls, fe, ls, method + 2);
    return pos <= method ? oc + 4 : pos === method + 1 ? oc + 2 : normal;
  }
  if (method === 'defn') return oc + 2;
  if (name[0] !== ':') { const m = /^(?:\S+\/)?(def[a-z]*|with-)/.exec(name); if (m && !m[1].startsWith('default')) return oc + 2; }
  return normal;
}
/* The spec that applies at the list opening at OPEN, its head NAME (null when its first element is no symbol), which
   is the POSth element of its parent's list when DEPTH > 0: the head's own, or else what the lists around it give
   for this element, read as clojure-mode does (a spec of one element applies to the list itself, or to every element
   when it is a list; a longer one to the element at its position, the last element to the rest). */
function cljSpecAt(t: EdText, cls: ArrayLike<number>, open: number, name: string | null, depth: number,
  col: LispIndentLayout['column'], enclosing: LispIndentLayout['enclosing'], pos = 0): CljSpec | undefined {
  let method = name ? cljMethod(name) : undefined;
  if (method === undefined && depth < 3) {
    const up = enclosing(open);
    if (up !== null && col(open) > 0) {
      let k = 0, p = up + 1;
      for (let e = forwardSexp(t, cls, p); e !== null && e <= open; p = e, e = forwardSexp(t, cls, p)) k++;
      const hd = listHead(t, cls, up);
      method = cljSpecAt(t, cls, up, hd && !/^[(["{`~^@\\]/.test(t.charAt(hd[0])) ? t.slice(hd[0], hd[1]) : null, depth + 1, col, enclosing, k);
    }
  }
  if (typeof method === 'number') method = [method];
  if (method === 'defn') return pos === 0 ? 'defn' : undefined;
  if (!Array.isArray(method) || !method.length) return undefined;
  if (method.length === 1) return pos === 0 || Array.isArray(method[0]) ? method[0] : undefined;
  return method[Math.min(pos, method.length - 1)];
}
function indentLine(b: EdBuffer) {
  const t = b.rope, ls = bol(t, b.pt);
  const cls = lexOf(b)!;
  const want = lispIndentFor(t, cls, ls, lispDialect(b) || 'scheme');
  if (want === null) return;
  let ie = ls; while (ie < t.length && (t.charAt(ie) === ' ' || t.charAt(ie) === '\t')) ie++;
  const have = column(t, ie);
  const offset = b.pt - ie;
  if (have !== want) {
    const save = b.pt; b.pt = ls; deleteText(b, ls, ie); b.pt = ls; insertText(b, ' '.repeat(want));
    b.pt = offset > 0 ? ls + want + offset : ls + want; void save;
  } else if (offset < 0) b.pt = ie;
}

/* Margin edits don't change Lisp tokens. Use the original lex and coordinates,
   but measure columns after any earlier planned margin on the same row. */
function lispIndentEdits(b: EdBuffer, from: number, to: number) {
  const source = b.rope, last = bol(source, to), dialect = lispDialect(b) || 'scheme';
  type Margin = [number, number, string];
  const rows: Margin[] = [], changed = new Map<number, Margin>();
  const cls = lexOf(b)!, stack: number[] = [];
  const parents = dialect === 'cl' || dialect === 'clojure' ? new Map<number, number | null>() : null;
  let line = -1, bracket = cls.indexOf(C.PAR), units = 0;
  const layout: LispIndentLayout = {
    column: p => {
      const start = bol(source, p), row = changed.get(start);
      return row && p >= row[1] ? column(source, p, row[1], row[2].length) : column(source, p, start);
    },
    enclosing: p => p === line ? stack.at(-1) ?? null : parents?.get(p) ?? null,
  };
  for (let s = bol(source, from); ;) {
    line = s;
    while (bracket >= 0 && bracket < s) {
      if (openAt(source, bracket)) {
        parents?.set(bracket, stack.at(-1) ?? null);
        stack.push(bracket);
      } else stack.pop();
      bracket = cls.indexOf(C.PAR, bracket + 1);
    }
    const e = eol(source, s);
    if (physicalContentEnd(source, e) > s) {
      const want = lispIndentFor(source, cls, s, dialect, layout);
      if (want !== null) {
        let p = s;
        while (source.charCodeAt(p) === 32 || source.charCodeAt(p) === 9) p++;
        if (column(source, p, s) !== want) {
          units += p - s + want + 32;
          if (units > LOG_UNITS / 2 || rows.length >= LOG_EDITS / 2)
            return signal('user-error', 'Lisp indentation exceeds its edit budget');
          const row: Margin = [s, p, ' '.repeat(want)];
          rows.push(row);
          changed.set(s, row);
        }
      }
    }
    if (s >= last || e >= source.length) return rows;
    s = e + 1;
  }
}

/* ---------- keymaps ---------- */
interface Keymap extends EdKeymap {}
class Keymap {
  constructor(name?: string | null) { this.name = (name || null) as string; this.map = new Map(); this.parent = null; }
  __print() { return '#<keymap' + (this.name ? ' ' + this.name : '') + '>'; }
  get __type() { return 'keymap'; }
}
const PREFIX = Symbol('prefix');
const ALIAS: Record<string, string> = { '<return>': 'RET', '<tab>': 'TAB', '<backtab>': 'S-TAB', '<backspace>': 'DEL', '<escape>': 'ESC', '<space>': 'SPC', ' ': 'SPC', '<delete>': '<deletechar>', 'C-[': 'ESC', 'C-i': 'TAB', 'C-m': 'RET' };
function normKey(k: string) {
  if (ALIAS[k]) return ALIAS[k];
  const mods = new Set();
  let rest = k;
  while (/^[ACHMSs]-./.test(rest)) { mods.add(rest[0]); rest = rest.slice(2); }
  rest = ALIAS[rest] || rest;
  const out = (mods.has('C') ? 'C-' : '') + (mods.has('M') ? 'M-' : '') + (mods.has('S') ? 'S-' : '') + rest;
  return ALIAS[out] || out;
}
function kbd(s: string) { return String(s).trim().split(/\s+/).filter(Boolean).map(normKey).join(' '); }
function defineKey(km: EdKeymap, keys: string, def: EdBinding) {
  const parts = kbd(keys).split(' ');
  let m = km;
  for (let k = 0; k < parts.length - 1; k++) {
    let sub = m.map.get(parts[k]);
    if (!(sub instanceof Keymap)) { sub = new Keymap(); m.map.set(parts[k], sub); }
    m = sub as EdKeymap;
  }
  const last = parts[parts.length - 1];
  if (def === false) m.map.delete(last); else m.map.set(last, typeof def === 'function' ? L.liveCallback(def) : def);
  return def;
}
function lookupIn(km: EdKeymap, parts: string[]) {
  let m: EdBinding | undefined = km;
  for (const p of parts) {
    if (!(m instanceof Keymap)) return undefined;
    let d = m.map.get(p);
    for (let par = m.parent; d === undefined && par; par = par.parent) d = par.map.get(p);
    if (d instanceof Sym) { const v = L.get(d.name); if (v instanceof Keymap) d = v; }
    m = d;
  }
  return m;
}
const KM = (name: string) => { const v = L.get(name); return v instanceof Keymap ? v : null; };
/* ---------- minor and derived modes (R4.25) ----------
   A minor mode is a command and a variable that holds its state, buffer-local unless the mode is
   global. Edwin Scheme has one binding per name, so the variable cannot share the command's name as in
   Emacs: it is NAME without -mode plus -enabled (electric-pair-mode sets electric-pair-enabled),
   unless define-minor-mode names one with :variable. Its keymap, the
   variable NAME-map, is searched after the Evil state maps and before the major mode's map. Its own
   Evil state maps (evil-define-key on the mode) are among the state maps, before the major mode's. A derived
   major mode records its parent: its keymap inherits the parent's, and Evil's per-mode maps of the
   parent apply to it too. */
const minorModes = new Map<string, EdMinorMode>();
const minorOn = (b: EdBuffer, m: EdMinorMode) => { const v = m.global ? L.get(m.variable) : localValue(b, m.variable); return v !== undefined && v !== false && v !== NIL; };
function minorMaps(b: EdBuffer) {
  const out: EdKeymap[] = [];
  for (const m of minorModes.values()) if (minorOn(b, m)) { const km = KM(m.name + '-map'); if (km) out.push(km); }
  return out;
}
function lighters(b: EdBuffer) { let s = ''; for (const m of minorModes.values()) if (m.lighter && minorOn(b, m)) s += m.lighter; return s; }
const modeParents = new Map<string, string>();
/* MODE and the modes it derives from, nearest first. */
function modeChain(mode: string) { const out = [mode]; for (let m = modeParents.get(mode), n = 0; m && n < 32; m = modeParents.get(m), n++) out.push(m); return out; }
function activeMaps(b?: EdBuffer | null) {
  b = b || E.current;
  hooks.prepareBuffer?.(b);
  const out: EdKeymap[] = [];
  if (b.minibuf && E.mini) for (const name of [`minibuffer-${E.mini.opts.kind}-map`, 'minibuffer-local-map']) { const m = KM(name); if (m) out.push(m); }
  const diff = globalThis.EdSideDiff?.keys(b);
  if (diff) out.push(diff);
  if (hooks.stateMaps) out.push(...hooks.stateMaps(b));
  if (minorModes.size) out.push(...minorMaps(b));
  const mm = KM(b.mode + '-map'); if (mm) out.push(mm);
  const g = KM('global-map'); if (g) out.push(g);
  if (b._ownerFolds && E.evil && !b.minibuf && (b.evilState === 'normal' || b.evilState === 'motion')) {
    const f = KM('owner-fold-map'); if (f) out.push(f);
  }
  return out;
}
function lookupWith(maps: EdKeymap[], seq: string) {
  const parts = seq.split(' ');
  let prefix = false;
  for (const m of maps) {
    const d = lookupIn(m, parts);
    if (d instanceof Keymap) { prefix = true; continue; }
    if (d !== undefined && d !== false && !prefix) return d;
  }
  return prefix ? PREFIX : undefined;
}
const fencePolicies = new Map<string, { fn: ReturnType<typeof L.get>; commands: Set<SchemeValue> }>();
function fencePolicy(name: string, cmd: SchemeValue) {
  const fn = L.get(name);
  if (typeof fn !== 'function') return false;
  let policy = fencePolicies.get(name);
  if (policy?.fn !== fn) {
    policy = { fn, commands: new Set(arr(L.apply(fn, []))) };
    fencePolicies.set(name, policy);
  }
  return policy.commands.has(cmd);
}
const listDisplayCommands = new Set(`excerpt-list-go-to-origin excerpt-list-load-more excerpt-list-refresh save-source-at-point
  query-replace replace-string evil-ex-substitute evil-ex-repeat-substitute
  eglot-mode eglot-stderr-buffer eglot-shutdown-all eglot-rename eglot-code-actions eglot-code-action-quickfix
  eglot-code-action-organize-imports eglot-format-buffer eglot-format-region flymake-show-buffer-diagnostics
  flymake-show-project-diagnostics flymake-goto-next-error flymake-goto-prev-error consult-eglot-symbols consult-imenu format-buffer
  eglot-find-implementation eglot-find-typeDefinition eglot-find-declaration evil-lookup
  evil-insert evil-append evil-insert-line evil-insert-0-line evil-append-line evil-enter-replace-state evil-normal-state evil-emacs-state
  evil-visual-insert evil-visual-append evil-yank evil-yank-line evil-yank-whole-lines
  completion-at-point corfu-next corfu-previous corfu-insert corfu-quit
  clipboard-yank system-clipboard-yank primary-yank yank yank-pop`.split(/\s+/));
function listDisplayCommand(cmd: SchemeValue) {
  return cmd instanceof Sym && (listDisplayCommands.has(cmd.name) || !!L.prop(cmd, 'list-search-display'));
}
function listLanguageMaps(t: InlineTarget, ownerMaps: EdKeymap[]) {
  const raw = t.list?.raw, saved = t.view.locals;
  if (raw) t.view.locals = t.list!.item.source.locals;
  let language: EdKeymap[];
  try { language = activeMaps(t.view); }
  finally { if (raw) t.view.locals = saved; }
  const global = KM('global-map'), tail = ownerMaps.findIndex(map => map === KM(t.source.mode + '-map') || map === global);
  const end = tail < 0 ? ownerMaps.length : tail, extra = language.filter(map => !ownerMaps.includes(map));
  // Interleave private and displayed state/minor maps around their shared
  // state maps so an active language minor binding is not shadowed by default.
  const maps: EdKeymap[] = [];
  let j = 0;
  for (let i = 0; i < end; i++) {
    const map = ownerMaps[i], same = language.indexOf(map, j);
    if (same >= 0) { maps.push(...language.slice(j, same)); j = same + 1; }
    maps.push(map);
  }
  for (; j < language.length && language[j] !== global; j++) maps.push(language[j]);
  maps.push(...ownerMaps.slice(end));
  return { local: extra, maps: [...new Set(maps)] };
}
function listProjectsCommand(t: InlineTarget, def: SchemeValue, local = false) {
  const cmd = L.cmdSym(def);
  if (fencePolicy('fence-container-commands', cmd) || listDisplayCommand(cmd)) return false;
  if (t.list?.raw && (cmd === intern('kill-region') || cmd === intern('kill-line') ||
      t.source.visual === 'block' && fencePolicy('excerpt-list-block-commands', cmd))) return false;
  if (cmd === intern('self-insert-command') &&
      ((globalThis.EdCursors?.count(t.window) ?? 1) > 1 || t.list?.raw && !modeChain(t.view.mode).includes('prog-mode'))) return false;
  return local || fencePolicy('fence-editing-commands', cmd);
}
function fenceBinding(t: InlineTarget, seq: string, ownerMaps: EdKeymap[], owner: ReturnType<typeof lookupWith>):
    { def: ReturnType<typeof lookupWith>; projected: boolean } {
  if (t.list) {
    if (owner && owner !== PREFIX && (fencePolicy('fence-container-commands', L.cmdSym(owner)) ||
        L.cmdSym(owner) === intern('excerpt-list-go-to-origin') || L.cmdSym(owner) === intern('save-source-at-point') ||
        L.cmdSym(owner) === intern('excerpt-list-load-more') || L.cmdSym(owner) === intern('excerpt-list-refresh')))
      return { def: owner, projected: false };
    const { local, maps } = listLanguageMaps(t, ownerMaps), def = lookupWith(maps, seq);
    if (def === PREFIX || !def) return { def, projected: false };
    const key = seq.split(' ');
    return { def, projected: listProjectsCommand(t, def, local.some(m => lookupIn(m, key) === def)) };
  }
  if (owner && owner !== PREFIX && fencePolicy('fence-container-commands', owner)) return { def: owner, projected: false };
  const maps = activeMaps(t.view), def = lookupWith(maps, seq);
  if (def === PREFIX) return { def, projected: false };
  const key = seq.split(' ');
  const local = def && maps.some(m => !ownerMaps.includes(m) && lookupIn(m, key) === def);
  if (local) return { def, projected: !fencePolicy('fence-container-commands', def) };
  if (seq === 'TAB' || seq === 'RET') {
    const fallback = L.call('fence-editing-key', [seq, E.evil && t.view.evilState ? intern(t.view.evilState) : false]);
    if (fallback instanceof Sym && (!def || !owner || owner !== def)) return { def: fallback, projected: true };
  }
  if (def && fencePolicy('fence-editing-commands', def)) return { def, projected: true };
  return { def: owner, projected: !!owner && owner !== PREFIX && fencePolicy('fence-editing-commands', owner) };
}
function lookupKey(seq: string, b?: EdBuffer | null) {
  const maps = activeMaps(b), owner = lookupWith(maps, seq), target = inlineTarget(b || E.current);
  return target ? fenceBinding(target, seq, maps, owner).def : owner;
}
function whereIs(cmd: SchemeValue, maps?: EdKeymap[]) {
  const out: string[] = [];
  const walk = (m: EdKeymap, pre: string, seen: Set<EdKeymap>) => {
    if (seen.has(m)) return; seen.add(m);
    for (const [k, d] of m.map) {
      const seq = pre ? pre + ' ' + k : k;
      if (d instanceof Keymap) walk(d, seq, seen); else if (sameCmd(d, cmd)) out.push(seq);
    }
    if (m.parent) walk(m.parent, pre, seen);
  };
  for (const m of maps || activeMaps(E.win)) walk(m, '', new Set());
  return [...new Set(out)].filter(s => maps || sameCmd(lookupKey(s, E.win), cmd)).sort((a, b) => a.length - b.length);
}
/* Two command designators name the same command: the same symbol, the same procedure, or a symbol and the procedure it holds. */
function sameCmd(a: EdBinding | undefined, b: EdBinding | undefined) {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === PREFIX || b === PREFIX) return false;
  const fa = L.fnOrNull(a as SchemeValue), fb = L.fnOrNull(b as SchemeValue);
  return !!fa && fa === fb;
}

/* ---------- decoding browser key events into Emacs key descriptions ---------- */
const SPECIAL: Record<string, string> = { Enter: 'RET', Backspace: 'DEL', Tab: 'TAB', Escape: 'ESC', ArrowUp: '<up>', ArrowDown: '<down>', ArrowLeft: '<left>', ArrowRight: '<right>',
  Delete: '<deletechar>', Home: '<home>', End: '<end>', PageUp: '<prior>', PageDown: '<next>', Insert: '<insert>' };
const CODEMAP: Record<string, string[]> = { Comma: [',', '<'], Period: ['.', '>'], Slash: ['/', '?'], Semicolon: [';', ':'], Quote: ["'", '"'], BracketLeft: ['[', '{'],
  BracketRight: [']', '}'], Backslash: ['\\', '|'], Minus: ['-', '_'], Equal: ['=', '+'], Backquote: ['`', '~'], Space: ['SPC', 'SPC'] };
const SHIFT_DIGIT = ')!@#$%^&*(';
function keyName(e: EdKeyEvent) {
  if (/^(Shift|Control|Alt|Meta|CapsLock|AltGraph|OS|Hyper|Super|Fn|Dead|Unidentified|Process)$/.test(e.key) || e.isComposing) return null;
  if (e.metaKey) return null;                        // leave Cmd/Super shortcuts to the browser
  if (e.ctrlKey && e.shiftKey && e.code === 'KeyV') return null; // let the browser paste
  if (e.getModifierState && e.getModifierState('AltGraph') && e.key.length === 1) return e.key;
  const ctrl = e.ctrlKey, meta = e.altKey;
  let base;
  if (SPECIAL[e.key]) base = SPECIAL[e.key];
  else if (/^F\d{1,2}$/.test(e.key)) base = '<f' + e.key.slice(1) + '>';
  else if (ctrl || meta) {
    const c = e.code!;
    if (/^Key[A-Z]$/.test(c)) base = e.shiftKey && !ctrl ? c[3] : c[3].toLowerCase();
    else if (/^Digit\d$/.test(c)) base = e.shiftKey ? SHIFT_DIGIT[+c[5]] : c[5];
    else if (CODEMAP[c]) base = CODEMAP[c][e.shiftKey ? 1 : 0];
    else if (e.key.length === 1) base = e.key;
    else return null;
  } else if ([...e.key].length === 1) base = e.key === ' ' ? 'SPC' : e.key;
  else return null;
  return normKey((ctrl ? 'C-' : '') + (meta ? 'M-' : '') + (e.shiftKey && base.length > 1 && (base[0] === '<' || base === 'TAB') ? 'S-' : '') + base);
}
const selfInsertable = (k: string) => k === 'SPC' || [...k].length === 1;
const keyChar = (k: string) => k === 'SPC' ? ' ' : k === 'RET' ? '\n' : k === 'TAB' ? '\t' : selfInsertable(k) ? k : null;

/* ---------- echo area and messages ---------- */
function message(s: string) {
  if (inBufferEditPlan()) {
    const d = editReplay!;
    if ((d.messageUnits += s.length + 1) > LOG_UNITS) refuse('Checked replay output is too large');
    if (s) d.messages.push(s);
    return;
  }
  E.echo = E.startError && s !== E.startError ? `${E.startError}\n${s}` : s;
  if (s) appendMessages(s + '\n');
}
function appendMessages(text: string, linePrefix = '') {
  const b = getBufferCreate('*Messages*'), end = b.rope.length, point = b.pt;
  // Appending to the host log should not create a draft or make an existing
  // user edit in its buffer look saved.
  const clean = !b.file && !b.modified && (!end || atSavedRevision(b));
  const was = E.inhibitRO; E.inhibitRO = true;
  try {
    b.pt = end;
    insertText(b, !end || b.rope.charCodeAt(end - 1) === 10 ? linePrefix + text : text);
    b.pt = point === end ? b.rope.length : point;
    if (clean) markSaved(b);
  } finally { E.inhibitRO = was; }
  return b;
}
function ding() { if (E.frame && E.frame.backend) { if (E.frame.backend.bell) E.frame.backend.bell(); return; } const f = E.frame && E.frame.root; if (!f) return; f.classList.remove('bell'); void f.offsetWidth; f.classList.add('bell'); }
function errorText(e: unknown) {
  if (e instanceof SchemeError) return L.errorMessage(e);
  if (e instanceof L.S.Raise) return L.S.liveErrorMessage(e);
  if (e instanceof L.Escape) return 'Escape procedure called outside its extent';
  if (e instanceof RangeError) return 'Recursion too deep (stack overflow)';
  console.error(e);
  return 'Internal error: ' + (e && (e as Error).message);
}
const QUIET = L.QUIET;
function quietQuit(): never { L.quit(true); }
// Keep a normal, catchable Scheme condition. If it reaches the command loop
// after focus has moved, only the initiating frame should announce it.
const errorFrames = new WeakMap<object, EdFrameState>();
function userErrorInFrame(frame: EdFrameState, text: string, condition = 'user-error'): never {
  const error = new SchemeError(condition, text, []);
  errorFrames.set(error, frame); throw error;
}
function reportError(e: unknown) {
  if (L.isQuit(e)) { if (!L.isQuietQuit(e)) { E.echo = 'Quit'; ding(); } return; }
  if (globalThis.Ed.jobs?.reported(e)) return;
  if (e instanceof SchemeError) {
    const frame = errorFrames.get(e);
    if (frame) {
      if (frame === E.implicit || E.frames.some(f => f === frame)) {
        withFrame(frame, () => message(e.message));
        if (frame === (E.frame ?? E.implicit)) ding();
        scheduleRender();
      }
      return;
    }
  }
  message(errorText(e)); ding();
}

/* ---------- the input queue ---------- */
// A command can opt in to keeping one input target through its spec and body.
// The minibuffer temporarily becomes current without changing that target.
type InputTarget = ((mini?: EdMini) => boolean) & { fence?: true; listSearch?: EdBuffer };
let commandInput: InputTarget | undefined, keyInput: InputTarget | undefined;
function captureInputTarget(inline = inlineRunning?.view === E.current ? inlineRunning : null, projectionDispatch = false, listSearch = false, snapshot: boolean | 'key' = false): InputTarget {
  const frame = E.frame || E.implicit, window = frame.sel, shown = window?.buffer;
  const b = E.current, generation = selectionGeneration, point = b.pt, ver = b.ver;
  const mode = b.keyModeVersion, shownMode = shown?.keyModeVersion, evil = E.evil;
  const restriction = b.restriction;
  const low = restriction?.s, high = restriction?.e;
  const fence = inline || listSearch ? null : captureFenceTarget();
  const live: InputTarget = mini => {
    if (generation !== selectionGeneration || frame !== (E.frame || E.implicit) ||
        frame.sel !== window || window?.buffer !== shown ||
        (mini ? frame.mini !== mini || E.current !== frame.minibuf : (inBufferEditPlan(b) ? E.current : inputBuffer()) !== b)) return false;
    // Snapshot readers interpret the next key against candidates from the original point and accessible text.
    if (snapshot && (b.pt !== point || b.ver !== ver || b.restriction !== restriction || restriction?.s !== low || restriction?.e !== high)) return false;
    if (snapshot === 'key' && (b.keyModeVersion !== mode || shown?.keyModeVersion !== shownMode || E.evil !== evil)) return false;
    if (inline) return inlineStillHere(inline);
    if (listSearch) return b === shown && b.ver === ver && b.restriction === restriction;
    if (fence) return fence(b);
    // A dispatcher must not reinterpret a prose command as a fence command.
    // An already bound reader may move point to a match inside the same buffer.
    const body = projectionDispatch && b === shown && (b.pt !== point || b.ver !== ver) && inlineBodyAt(b);
    return !body || !languageMode(body.lang);
  };
  if (inline || fence) live.fence = true;
  if (listSearch) live.listSearch = b;
  return live;
}
function requireInputTarget(input: InputTarget | undefined, mini?: EdMini) {
  if (input && !input(mini)) {
    if (input.fence) signal('user-error', 'Fence command cancelled: its source or window changed');
    quietQuit();
  }
}
// Key snapshots expire before the motion or operator publishes its own point, mode, or text changes.
// Recursive readers may strengthen a caller's lease, never substitute a weaker one.
function captureKeyOrigin() { return captureInputTarget(undefined, false, false, 'key'); }
function bothInputs(a: InputTarget | undefined, b: InputTarget | undefined): InputTarget | undefined {
  if (!a || !b) return a ?? b;
  const live: InputTarget = mini => a(mini) && b(mini);
  if (a.fence || b.fence) live.fence = true;
  return live;
}
async function withKeyOrigin<T>(read: () => Promise<T>): Promise<T> {
  const previous = keyInput;
  keyInput = bothInputs(previous, captureKeyOrigin());
  try { return await read(); } finally { keyInput = previous; }
}

const SENTINEL = '\u0000end-of-keys';
type MacroFrame = { keys: string[]; at: number; left: number; run: number };
let queue: (EdQueuedKey & { macro?: MacroFrame })[] = [];
// Keep physical typeahead until the user returns to its frame, without selecting
// that frame to run background commands. Macros, prompt answers and stale targets
// have no such lease. A resumed prefix must end before the next live keystroke.
const parkedInput = new WeakMap<EdFrameState, { window: EdWindow; buffer: EdBuffer; keys: EdQueuedKey[] }>();
let dispatchingParkedInput: EdQueuedKey | undefined;
function parkFrameInput(frame: EdFrame | null) {
  const owner = frame ?? E.implicit, window = owner.sel;
  let kept = 0;
  for (const it of queue) {
    if (it.frame !== frame) { queue[kept++] = it; continue; }
    if (!it.real || it.noRecord || it.confirmation || !window || owner.mini || owner.prompt !== null ||
        (it.resumed ?? it.generation) !== selectionGeneration) continue;
    let batch = parkedInput.get(owner);
    if (!batch) parkedInput.set(owner, batch = { window, buffer: window.buffer, keys: [] });
    batch.keys.push(it);
  }
  queue.length = kept;
}
function resumeFrameInput(frame: EdFrame | null) {
  const owner = frame ?? E.implicit, batch = parkedInput.get(owner);
  if (!batch) return;
  parkedInput.delete(owner);
  if (owner.sel !== batch.window || owner.sel.buffer !== batch.buffer || owner.mini || owner.prompt !== null) return;
  for (const it of batch.keys) it.resumed = selectionGeneration;
  batch.keys.push({ k: SENTINEL, real: false, frame });
  queue = batch.keys.concat(queue);
}
// Typeahead received during a bounded round trip belongs to the displayed
// occurrence, not to whatever replaces it if a snapshot/peer edit wins.
type SharedInputPin = { source: EdBuffer; view: EdBuffer; window: EdWindow; generation: number; occurrence?: number; ver: number };
let awaitingInput: SharedInputPin | undefined, lastInputPin: SharedInputPin | undefined, queuedSharedQuit = false;
const queuedPins = new WeakMap<EdQueuedKey, SharedInputPin>();
function validSharedInput(pin: SharedInputPin) {
  const { source, view, window } = pin;
  return source.ver === pin.ver && pin.generation === selectionGeneration && window === selWin() &&
    (pin.occurrence !== undefined ? window.buffer === view && listOccurrence(view)?.id === pin.occurrence :
      window.buffer === view ? !!excerptBounds(view) : window.buffer === source && fenceContext(source, source.pt) === view);
}
// Capture at enqueue, not at dispatch: a deletion, paste or bound function key
// is just as capable of changing the next window as a printing key. Keys typed
// during one run share a lease; only its own sequenced delivery advances it.
function sharedInputPin(source: EdBuffer, view: EdBuffer, window: EdWindow, occurrence?: number) {
  if (lastInputPin?.source === source && lastInputPin.view === view && lastInputPin.window === window &&
      lastInputPin.ver === source.ver && lastInputPin.generation === selectionGeneration && lastInputPin.occurrence === occurrence)
    return lastInputPin;
  return lastInputPin = { source, view, window, occurrence, generation: selectionGeneration, ver: source.ver };
}
// Typeahead on a generated separator has no occurrence. Pin the recipe
// itself, even for local notes and replayed keys. A proved edit by this
// view retains that lease; a peer edit or a reopened view never does.
let replayRecipe: (() => boolean) | undefined;
function captureRecipeInput() {
  const w = selWin(), b = w?.buffer, recipe = b?.excerptList?.tangle;
  if (!recipe || E.mini) return;
  const gen = selectionGeneration, layout = recipe.generation;
  return () => selectionGeneration === gen && w === selWin() && w!.buffer === b && recipe.generation === layout;
}
function enqueueKey(it: EdQueuedKey) {
  it.generation = selectionGeneration;
  it.tangleInput = captureRecipeInput();
  let pin = awaitingInput?.window === selWin() && awaitingInput?.generation === selectionGeneration ? awaitingInput : undefined;
  if (!pin && !E.mini) {
    const window = selWin(), b = window?.buffer;
    if (window && b) {
      if (b.excerptList) {
        const occ = listOccurrence(b);
        if (occ?.source.shared) pin = sharedInputPin(occ.source, b, window, occ.id);
      } else if (b.excerpt?.source?.shared) pin = sharedInputPin(b.excerpt.source, b, window);
      else if (b.shared) {
        const view = fenceContext(b, b.pt);
        if (view) pin = sharedInputPin(b, view, window);
      }
    }
  }
  if (pin) {
    queuedPins.set(it, pin);
    if (it.k === 'C-g') queuedSharedQuit = true;
  }
  queue.push(it); wakeUp();
}
const MINI_RESUME = '\u0000minibuffer-ready';
const DEFERRED_COMMAND = '\u0000deferred-command';
const deferredCommands: (() => void | Promise<void>)[] = [];
function deferCommand(fn: () => void | Promise<void>) { deferredCommands.push(fn); wakeUp(); }
function wakeUp() { if (wake) { const w = wake; wake = null; w(); } }
function refuseKeyRead(): never {
  return signal('user-error', 'Background tasks cannot read keys; defer a command (Ed.deferCommand) to ask');
}
/* Who reads keys, decided once where a read starts, while L.S.threadState is still the reader's thread (after an
   await it is not): the command loop and the command threads it runs own the keys. Any other reader is a guest: it
   gives way to an owner that arrives, and of two guests the one whose read started first reads (a minibuffer keeps
   the keys over a question asked while a command run from it worked). Threads started outside a command
   (or for a background owner) never read, nor does a guest thread once it gave way. A live evaluation
   (scheme-dev.ts) also runs outside the loop, but the user started it: its read waits for a turn (keyTurn). */
type ThreadClass = 'owner' | 'guest' | 'refused' | 'live';
const threadClass = new WeakMap<SchemeThreadState, ThreadClass>();
const LOOP_READER: EdKeyReaderClass = { guest: false, thread: null, started: 0 };
let readsStarted = 0;
function keyReaderClass(): EdKeyReaderClass {
  const thread = L.S.threadState, cls = thread && threadClass.get(thread);
  if (cls === 'refused') refuseKeyRead();
  return { guest: cls !== 'owner' && cls !== 'live', thread, started: ++readsStarted };
}
/* Take the keys for AS (from keyReaderClass, by default), refusing it if it may not, before it shows a prompt.
   A displaced guest's prompt goes at once, so the new reader's own prompt is the one it later puts back. */
function startKeyRead(as = keyReaderClass(), topLevel = false) {
  if (as.turn?.over) quietQuit();
  if (!topLevel && keyReader && !(keyReader.guest && (!as.guest || as.started < keyReader.started))) refuseKeyRead();
  const out = keyReader;
  if (out) {
    keyReader = null; out.refused = true; out.hide?.();
    if (out.thread && threadClass.get(out.thread) === 'guest') threadClass.set(out.thread, 'refused');
    wakeUp();
  }
  return as;
}
/* The turn of the live evaluation (one runs at a time) to ask: the command loop grants it between two commands, as a
   deferred command that lasts until endKeyTurn. So nobody else reads keys meanwhile, and the prompt never meets a
   command half done. A reader belongs to the turn it asked in: once that is over, it quits instead of taking a key. */
let keyTurnNow: EdKeyTurn | null = null;
function allowKeyTurns(thread: SchemeThreadState) { threadClass.set(thread, 'live'); }
/* The turn of the running thread, asked for if it has none; null for a thread that is no live evaluation. */
function keyTurn(): EdKeyTurn | null {
  const thread = L.S.threadState;
  if (!thread || threadClass.get(thread) !== 'live') return null;
  if (keyTurnNow?.thread !== thread) {
    endKeyTurn();
    const grant = Promise.withResolvers<void>(), over = Promise.withResolvers<void>();
    const turn: EdKeyTurn = keyTurnNow = { thread, granted: grant.promise, frame: FS(), asked: true, over: false, end() {
      turn.over = true;
      wakeUp(); // its reader, to quit
      grant.reject(new SchemeError('quit', 'Quit', [])); // if it still waits
      over.resolve();
    } };
    deferCommand(async () => {
      if (turn.over) return;
      if (turn.frame !== FS()) return endKeyTurn(thread); // as an open prompt quits when another frame is selected
      grant.resolve();
      try { await waitForCommand(over.promise, thread, Infinity); }
      catch { hooks.interruptEvaluation?.(); }
    });
  }
  keyTurnNow!.asked = true;
  return keyTurnNow;
}
/* Call before a slice of THREAD, and the result after it: a turn the slice did not ask in again is over, once the
   evaluation WAITS for something else or no key typed ahead is left for its next question. */
function keyTurnSlice(thread: SchemeThreadState) {
  const turn = keyTurnNow?.thread === thread ? keyTurnNow : null;
  if (turn) turn.asked = false;
  return (waits: boolean) => { if (turn && !turn.asked && (waits || !queue.length)) endKeyTurn(thread); };
}
function endKeyTurn(thread = keyTurnNow?.thread) {
  const turn = keyTurnNow;
  if (!turn || turn.thread !== thread) return;
  keyTurnNow = null;
  turn.end();
}
/* startKeyRead for a new question, after the turn it may have to wait for. An evaluation's prompt never opens within
   the slice that asks, where the buffer of the evaluation is current and not the one on the screen; others open at once. */
function askKeys(): EdKeyReaderClass | Promise<EdKeyReaderClass> {
  const turn = keyTurn(), as = { ...keyReaderClass(), turn };
  const turnOrSlice = turn ? turn.granted : as.thread?.liveEvaluation === undefined ? null : Promise.resolve();
  return turnOrSlice ? turnOrSlice.then(() => startKeyRead(as)) : startKeyRead(as);
}
let commandSlices = 0;
interface ForegroundWait { quit(): boolean; thread: SchemeThreadState | null; runner: boolean }
const foregroundWaits = new Map<EdFrameState, ForegroundWait[]>();
function onForegroundQuit(quit: () => boolean, owner = FS(), thread = L.S.threadState, runner = false) {
  let waits = foregroundWaits.get(owner);
  if (!waits) foregroundWaits.set(owner, waits = []);
  const waiter = { quit, thread, runner };
  waits.push(waiter);
  return () => {
    const i = waits.indexOf(waiter);
    if (i < 0) return;
    waits.splice(i, 1);
    if (!waits.length) foregroundWaits.delete(owner);
  };
}
function interruptForeground(owner: EdFrameState) {
  const waits = foregroundWaits.get(owner), last = waits?.at(-1);
  if (!last) return false;
  // A Scheme runner can wrap its own job wait. Give that job's cancellation
  // hook first refusal, never one belonging to an older command.
  if (last.runner) for (let i = waits!.length - 2; i >= 0; i--) {
    const w = waits![i];
    if (w.thread === last.thread && !w.runner) return w.quit();
  }
  return last.quit();
}
// The token identifies the prompt a device key was addressed to. It is
// authority only while its frame and selection generation are still live.
type Confirmation = { frame: EdFrame | null; generation: number; window: EdWindow | null; buffer?: EdBuffer; validate?: () => void };
let confirmation: Confirmation | undefined;
function confirmationToken(frame: EdFrame | null) {
  return confirmation?.frame === frame && E.frame === frame && confirmation.generation === selectionGeneration ? confirmation : undefined;
}
function changedConfirmation(token: Confirmation): never {
  token.validate?.(); // Prefer the command's explanation, e.g. which save target changed.
  return signal('user-error', 'Confirmation target changed');
}
/* The device key that started a command, with the selected buffer as it was then. Only that
   command's own thread can take it, once, and only while nothing changed the input target since. Scheme,
   macros, repeats, timers and injected keys never carry one. */
let commandKey: EdFreshKey | undefined;
const freshKeys = new WeakMap<SchemeThreadState, EdFreshKey>();
function freshKey(command: SchemeValue): EdFreshKey {
  const b = E.current;
  return { frame: FS(), window: selWin(), generation: selectionGeneration, buffer: b, ver: b.ver, pt: b.pt, locals: b.meta?.locals, command };
}
function takeFreshKey(): EdFreshKey | undefined {
  const state = L.S.threadState, key = state && freshKeys.get(state);
  if (!key) return;
  freshKeys.delete(state!);
  return key.frame === FS() && key.window === selWin() && key.generation === selectionGeneration ? key : undefined;
}
/* Discard authority starts at the first device key, not after a prompt or
   a hook has run. It is never stored in Scheme, a macro or minibuffer text. */
const discardKeys = new WeakMap<EdQueuedKey, EdKeyboardDiscard>();
function captureKeyboardDiscard(origin: object | undefined): EdKeyboardDiscard | undefined {
  const owner = FS(), window = owner.sel, tab = owner.tab, b = window?.buffer;
  if (!b || b !== E.current || owner.mini || E.depth || !E.evil) return;
  const generation = selectionGeneration, binding = window.displayBinding, revision = excerptSourceToken(b),
    dirty = b.dirtyGeneration, file = b.file, name = b.name, disk = b.disk, receipt = disk?.revision,
    browser = b.browserRevision, coding = b.fileCodingVersion, exit = hooks.killEmacs,
    incarnation = b.sync?.incarnation, route = b.meta?.fileIdentity, readOnly = b.readOnly;
  const debugClose = hooks.bindDebuggerClose?.(b, origin);
  const drafts = exit ? Ed.captureExitDrafts() : undefined;
  let used = false;
  return async processCode => {
    if (used) return signal('user-error', 'This discard request has already been used');
    used = true;
    let active = true, callbacks: (() => void)[] | undefined;
    const cancel = () => {
      active = false;
      callbacks?.forEach(stop => stop());
      callbacks = undefined;
    };
    const check = () => {
      if (!active) quietQuit();
      if (owner !== (E.frame ?? E.implicit) || generation !== selectionGeneration || owner.tab !== tab ||
          owner.sel !== window || window.buffer !== b || window.displayBinding !== binding || E.current !== b ||
          !bufferLive(b) || excerptSourceToken(b) !== revision || b.dirtyGeneration !== dirty ||
          b.file !== file || b.name !== name || b.disk !== disk || b.disk?.revision !== receipt ||
          b.browserRevision !== browser || b.fileCodingVersion !== coding || hooks.killEmacs !== exit ||
          b.sync?.incarnation !== incarnation || b.meta?.fileIdentity !== route || b.readOnly !== readOnly)
        signal('user-error', 'Discard cancelled: its original window, buffer or revision changed');
      debugClose?.check();
    };
    check();
    if (processCode === undefined && quitLeavesWindow(window)) { deleteWindow(window); return false; }
    if (!exit && (processCode !== undefined || name === '*scratch*')) {
      message('Edwin lives in this page; close the tab to leave'); return false;
    }
    const checkCommit = () => {
      check();
      if (processCode === undefined && quitLeavesWindow(window))
        signal('user-error', 'Discard cancelled: its window layout changed');
    };
    const quit = () => {
      if (!active || owner.prompt !== null) return false;
      cancel(); return true;
    };
    const remove = onForegroundQuit(quit, owner);
    try {
      if (takeQueuedQuit(owner)) quit();
      checkCommit();
      if (drafts) return await Ed.quitProgram(processCode ?? 0, () => { checkCommit(); drafts(); });
      return await Ed.closeDiscardBuffer(b, checkCommit, stop => (callbacks ??= []).push(stop), debugClose?.closed);
    } finally { remove(); cancel(); }
  };
}
function feedKey(k: string, deviceInput = false, frame = E.frame, keyboard = false) {
  if (frame !== E.frame) return;
  if (k === 'C-g' && (awaitingInput && hooks.cancelGuarded?.(awaitingInput.source) || interruptForeground(frame ?? E.implicit)
      || hooks.cancelFileNameStart?.(frame ?? E.implicit))) return;
  const reader = deviceInput && confirmation?.frame === frame && confirmation.window === selWin() &&
    confirmation.buffer === confirmation.window?.buffer ? confirmation : undefined;
  const queued: EdQueuedKey = { k, real: true, frame, confirmation: reader, keyboard, typeahead: keyboard && E.running > 0,
    pasteText: k === '<cmd:clipboard-yank>' ? E.pasteText : undefined };
  if (hooks.captureCommandInput)
    queued.commandOrigin = hooks.captureCommandInput(E.mini ? E.minibuf : (selWin()?.buffer ?? E.current));
  if (keyboard && (k === ':' || k === 'Z')) {
    const discard = captureKeyboardDiscard(queued.commandOrigin);
    if (discard) discardKeys.set(queued, discard);
  }
  enqueueKey(queued);
  // A raw read takes C-g as a key, unless it takes an earlier one.
  if (k === 'C-g' && !commandSlices && !(keyReader?.raw && queue[0] === queued)) hooks.interruptEvaluation?.();
}
function takeQueuedQuit(owner = FS()) {
  const at = queue.findIndex(key => key.real && key.k === 'C-g' && (key.frame ?? E.implicit) === owner);
  if (at < 0) return false;
  queue.splice(at, 1);
  return true;
}
/* Give the input backend a turn, not the command dispatcher: other keys still belong
   to later commands. An active foreground I/O wait gets first refusal in jobs.ts. */
async function yieldCommand() {
  if (keyTurnNow && keyTurnNow.thread === L.S.threadState && queue.length) keyTurnNow.asked = true;
  commandSlices++;
  try {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 0);
    await promise;
  } finally { commandSlices--; }
}
const commandInterrupted = () => new SchemeError('command-interrupted', 'Scheme command interrupted', []);
// Consume the key only when the runner is about to throw it into the command.
function takeCommandInterrupt(state: SchemeThreadState) {
  if (state.inCommandQuitCleanup || !takeQueuedQuit(state.viewFrame)) return;
  globalThis.Ed.cancelLifecycleTask?.(state);
  return commandInterrupted();
}
/* LOOPS: of keys, running when the command began. C-g ends one that the command waits for (nextKey), and with it the
   command: a command that did not wait for the end of its keys would leave them to type in another text. */
async function waitForCommand(pending: Promise<unknown>, state: SchemeThreadState, loops: number, input?: InputTarget) {
  if (state.inCommandQuitCleanup) return pending;
  const { promise, reject } = Promise.withResolvers<never>();
  const owner = state.viewFrame ?? FS();
  const acceptsQuit = () => keyLoops <= loops && !owner.mini && owner.prompt === null && (!input || input());
  let interrupted = false;
  const quit = () => {
    // Recursive readers own input, including C-g, while their prompt is open.
    if (interrupted || !acceptsQuit()) return false;
    interrupted = true;
    globalThis.Ed.cancelLifecycleTask?.(state);
    hooks.cancelFileNameStart?.(owner);
    reject(commandInterrupted());
    return true;
  };
  const remove = onForegroundQuit(quit, owner, state, true);
  try {
    if (acceptsQuit() && takeQueuedQuit(owner)) interruptForeground(owner);
    return await Promise.race([pending, promise]);
  } finally { remove(); }
}
function feedClipboardCommand(command: EdQueuedClipboardCommand) {
  enqueueKey({ k: `<cmd:${command.name}>`, real: true, clipboard: command });
}
/* Push keys in front of the queue. Replayed keys are not recorded into keyboard macros. */
function unreadKeys(keys: string[], real = false) {
  if (globalThis.EdCursors?.secondary()) return;
  const tangleInput = replayRecipe ?? captureRecipeInput();
  const generation = dispatchingParkedInput?.generation ?? selectionGeneration, resumed = dispatchingParkedInput?.resumed;
  queue.unshift(...keys.map(k => ({ k, real, noRecord: real, again: !real, tangleInput, frame: E.frame, generation, resumed }))); wakeUp();
}
function pushSentinel(keys: string[]) {
  const tangleInput = replayRecipe ?? captureRecipeInput();
  queue.unshift(...keys.map(k => ({ k, real: false, tangleInput })), { k: SENTINEL, real: false }); wakeUp();
}
// Each iteration owns exactly the register's keys. Only a dispatcher at a command boundary
// may finish the frame; a character, motion, prefix or label reader cannot borrow the next key.
let macroRuns = 0;
/* RUN: of the macro whose keys are typed from now on. An insertion that goes on after the macro is another step. */
function setMacroRun(run?: number) {
  if (run === E.macroRun) return;
  flushPendingUndo(E.current);
  hooks.endInsertGroup?.(E.current);
  E.macroRun = run;
}
function replayMacro(keys: string[], count: number) {
  if (!keys.length || count <= 0 || globalThis.EdCursors?.secondary()) return;
  const tangleInput = replayRecipe ?? captureRecipeInput();
  queue.unshift({ k: '', real: false, frame: E.frame, generation: dispatchingParkedInput?.generation ?? selectionGeneration,
    resumed: dispatchingParkedInput?.resumed, tangleInput, macro: { keys, at: 0, left: count, run: E.macroRun ?? ++macroRuns } });
  wakeUp();
}
/* The next key, if it is one typed again (a count, ., a macro) and already known. */
function nextReplayedKey() {
  const it = queue[0], k = it?.macro ? it.macro.keys[it.macro.at] : it?.real === false ? it.k : undefined;
  return k === SENTINEL ? undefined : k;
}
function flushReplay() { for (let i = queue.length - 1; i >= 0; i--) if (!queue[i].real && queue[i].k !== SENTINEL) queue.splice(i, 1); }
/* Whether the keys queued after one that failed are typed all the same. */
const NOTHING_FOUND = /^(user-error|search-failed|(beginning|end)-of-(buffer|line))$/;
const foundNothing = (e: unknown) => e instanceof SchemeError && NOTHING_FOUND.test(e.kind) && !refusals.has(e);
const keepsReplay = (e: unknown) => !!hooks.keepReplay?.(L.isQuit(e) ? 'quit' : foundNothing(e) ? 'nothing' : 'error');
/* Keys typed again would keep the input backend waiting until the last one: a macro that runs itself has none. */
const REPLAY_TURN = 100; // ms
let keyLoops = 0; // of executeKeys
let inputTurn = 0; // when the backend last had a turn
let endReplay: 'quit' | 'moved' | undefined; // what came in it: C-g, or another window or buffer
const queuedQuit = () => queue.findIndex(key => key.real && key.k === 'C-g' && (key.frame ?? E.implicit) === FS());
async function replayTurn() {
  const generation = selectionGeneration;
  E.running++;
  try { await yieldCommand(); } finally { E.running--; }
  inputTurn = performance.now();
  endReplay = queuedQuit() >= 0 ? 'quit' : generation !== selectionGeneration ? 'moved' : undefined;
}
/* All loops of replayed keys have ended. C-g takes with it what was typed before it, and is then a key as any other,
   unless the macro is to go back to an insertion. */
function finishReplay() {
  const typed = endReplay === 'quit' ? queuedQuit() : 0;
  for (let i = typed - 1; i >= 0; i--) if (queue[i].real && (queue[i].frame ?? E.implicit) === FS()) queue.splice(i, 1);
  flushReplay();
  const back = !!hooks.replayEnded?.();
  if (endReplay === 'moved') message('Keys of the macro cancelled: its window changed');
  else if (back && takeQueuedQuit()) message('Quit');
  endReplay = undefined;
}
type KeyReadOpts = { as?: EdKeyReaderClass; hide?: () => void; raw?: boolean; sentinel?: boolean; mini?: EdMini; topLevel?: boolean; cancel?: EdPromptCancel; commands?: boolean; input?: InputTarget; checkInput?: (key: string) => void; event?: EdQueuedKey; confirmation?: Confirmation };
function nextKey(opts: KeyReadOpts & { commands: true }): Promise<string | EdQueuedClipboardCommand>;
function nextKey(opts?: KeyReadOpts): Promise<string>;
async function nextKey(opts?: KeyReadOpts) {
  const asked = opts?.topLevel ? startKeyRead(LOOP_READER, true) : opts?.as ? startKeyRead(opts.as) : askKeys();
  const reader: KeyReader = { ...(asked instanceof Promise ? await asked : asked), hide: opts?.hide, raw: opts?.raw };
  if (opts) opts.event = undefined;
  const target = inlineRunning?.view === E.current ? inlineRunning : null;
  const check = opts?.checkInput ?? (!opts?.topLevel && !opts?.mini ? pendingFenceInput() : null);
  const input = opts?.input ?? (!opts?.topLevel && !opts?.mini ? commandInput : undefined);
  const origin = !opts?.topLevel ? keyInput : undefined;
  const m = opts?.mini;
  const resume = opts?.commands ? m : undefined;
  const frame = E.frame;
  for (;;) {
    if (m?.done && 'error' in m.done) throw m.done.error;
    if (opts?.cancel?.cancelled || reader.turn?.over) quietQuit();
    if (opts?.confirmation && confirmationToken(frame) !== opts.confirmation) {
      // The window can have been replaced and restored before this reader
      // wakes. Discard its attempted answer, not the next window's typing.
      const answer = queue[0];
      if (answer?.confirmation === opts.confirmation && keyChar(answer.k) !== null) queue.shift();
      changedConfirmation(opts.confirmation);
    }
    // A model frame can keep a passive picker open while its ranking finishes.
    // Unwind before consuming actual input for the newly selected frame.
    if (!opts?.topLevel && frame !== E.frame && (!m || queue.length)) quietQuit();
    if (dispatchingParkedInput && dispatchingParkedInput.resumed !== selectionGeneration) quietQuit();
    requireInputTarget(origin, m);
    requireInputTarget(input, m);
    if (!opts?.topLevel && editReplay) editReplay.pin.validate();
    const replay = globalThis.EdCursors?.read();
    if (replay !== undefined) {
      if (opts?.confirmation) signal('user-error', 'Confirmation requires fresh input in this frame');
      check?.(replay); return replay;
    }
    const queued = queue[0], macro = queued?.macro, exhausted = macro && macro.at === macro.keys.length;
    const sentinel = queued?.k === SENTINEL || !!exhausted;
    if (endReplay && opts?.topLevel) { finishReplay(); continue; }
    if (opts?.topLevel && !queue.length && deferredCommands.length && !E.running) return DEFERRED_COMMAND;
    // Already queued keys (in particular C-g) precede a ready picker action.
    if (resume && (resume.done || ((!queue.length || sentinel) && resume.action && !resume.pending && E.mini === resume))) return MINI_RESUME;
    if (endReplay && opts?.commands) signal('quit'); // the command loop, outside of all others, finishes it
    if (opts?.commands && queued?.real === false && queued.k !== SENTINEL && performance.now() - inputTurn > REPLAY_TURN) {
      await replayTurn(); continue;
    }
    if (queue.length && !(sentinel && resume?.action && resume.pending)) {
      if (queued.frame !== undefined && queued.frame !== E.frame) {
        queue.shift();
        message('Typeahead cancelled: its frame changed');
        if (macro && !opts?.sentinel) quietQuit();
        continue;
      }
      if (queued.resumed !== undefined && queued.resumed !== selectionGeneration) { queue.shift(); continue; }
      if (macro && queued.tangleInput && !queued.tangleInput()) {
        queue.shift();
        message('Tangle typeahead cancelled: its preview changed');
        if (!opts?.sentinel) quietQuit();
        continue;
      }
      if (exhausted) {
        if (!opts?.sentinel) quietQuit();
        if (--macro.left > 0) macro.at = 0;
        else queue.shift();
        continue;
      }
      const it: EdQueuedKey = macro ? { k: macro.keys[macro.at++], real: false, tangleInput: queued.tangleInput,
        frame: queued.frame, generation: queued.generation, resumed: queued.resumed } : queue.shift()!;
      if (opts?.confirmation && it.k !== 'ESC' && it.k !== 'C-g' && it.k !== SENTINEL && it.confirmation !== opts.confirmation)
        signal('user-error', 'Confirmation requires fresh input in this frame');
      const pin = queuedPins.get(it);
      if (pin && !validSharedInput(pin)) {
        let text = keyChar(it.k) ?? '', n = 0;
        while (n < queue.length && queuedPins.get(queue[n]) === pin) text += keyChar(queue[n++].k) ?? '';
        if (n) queue.splice(0, n);
        message(`Shared typeahead cancelled: its source or window changed.${keepSharedInput(text)}`);
        continue;
      }
      if (!macro && it.tangleInput && !it.tangleInput()) {
        message('Tangle typeahead cancelled: its preview changed'); continue;
      }
      if (it.k === SENTINEL && !(opts && opts.sentinel)) { queue.unshift(it); quietQuit(); }
      if (it.clipboard && (!it.clipboard.valid() || (!opts?.commands && it.clipboard.name === 'primary-yank'))) continue;
      // An unpinned language prefix still discards its continuation on invalidation;
      // the origin checks above leave the key queued for the new target.
      if (target) { checkInlineTarget(target); if (E.current !== target.view) quietQuit(); }
      if (it.commandOrigin) it.commandPoint = E.current.pt;
      if (macro) setMacroRun(macro.run);
      else if (it.real) setMacroRun(); // keys that a command of the macro types again are of its run
      check?.(it.k);
      if (opts) opts.event = it;
      E.lastKeyReal = it.real;
      if (it.real) inputTurn = performance.now();
      if (it.k !== SENTINEL && !it.noRecord && it.clipboard?.name !== 'primary-yank' && hooks.recordKey) hooks.recordKey(it, !!macro);
      // A command that reads a key takes C-g for the end of itself only.
      if (it.k === 'C-g' && !opts?.commands && inBufferEditPlan()) L.quit();
      if (it.k !== SENTINEL && !it.clipboard) globalThis.EdCursors?.record(it.k);
      return opts?.commands && it.clipboard ? it.clipboard : it.k;
    }
    render();
    if (!awaitingInput) lastInputPin = undefined;
    if (!resume?.opts.beforeAction || !resume.action || !resume.pending) {
      E.idle = true;
      for (const r of idleWaiters.splice(0)) r();
    }
    setMacroRun();
    keyReader = reader;
    await new Promise<void>(r => { wake = r; });
    if (keyReader === reader) keyReader = null;
    if (reader.refused) refuseKeyRead();
    E.idle = false;
  }
}
const idleWaiters: (() => void)[] = [];
function whenIdle() {
  // At a recursive prompt deferred commands wait for input; at top level they are ready work.
  if (E.idle && !queue.length && (!deferredCommands.length || E.running || E.depth)) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  idleWaiters.push(resolve);
  return promise;
}

/* ---------- minibuffer: a recursive edit that runs commands until exit or abort ---------- */
/* With opts.boundary (a path: file-tree.ts) the candidates complete the input from the boundary on; what is before
   it stays as typed. No candidate is highlighted while that field is empty, so RET takes the input (a directory). */
const miniPrefix = (m: EdMini, text: string) => (m.opts.boundary ? text.slice(0, m.opts.boundary(text)) : '');
const miniIndex0 = (opts: EdMiniOpts, text: string) => (opts.noIndex || (opts.boundary && opts.boundary(text) >= text.length) ? -1 : 0);
async function readMini(prompt: string, initial?: string, completer?: EdCompleter | null, opts?: EdMiniOpts, onConfirmedChoice?: () => void) {
  if (inBufferEditPlan()) return refuse('A checked buffer replay cannot open a minibuffer');
  const asked = askKeys(), as = asked instanceof Promise ? await asked : asked;
  const cursors = globalThis.EdCursors, operator = E.current.evilState === 'operator';
  const check = pendingFenceInput();
  const input = commandInput;
  requireInputTarget(input);
  if (cursors?.secondary()) return operator ? cursors.readPrompt() : quietQuit();
  if (!operator) cursors?.single();
  opts = opts || {};
  const cancel = opts.cancel;
  if (cancel?.cancelled) quietQuit();
  if (E.mini) signal('error', 'Command attempted to use minibuffer while in minibuffer');
  const owner = FS(), mb = owner.minibuf, win = owner.sel;
  mb.text = initial || ''; mb.pt = mb.rope.length; mb.mark = null; mb.markActive = false; clearUndo(mb);
  const saved = { cur: E.current, prefix: E.prefixArg, cmd: E.thisCommand, keys: E.thisKeys, last: E.lastCommand };
  const m: EdMini = E.mini = { prompt, completer: completer || null, opts, histIdx: -1, history: opts.history || historyFor(opts.kind), done: null, index: miniIndex0(opts, mb.text), cache: null, cacheKey: null, scroll: 0 };
  // The count belongs to the command that asks, not to the first key typed here.
  E.prefixArg = null; E.uArg = false; E.uDigits = null;
  E.current = mb; E.echo = ''; E.miniFlash = '';
  E.depth++;
  if (cancel) cancel.onCancel = () => {
    if (!m.done) { m.action = undefined; m.done = { quit: true }; wakeUp(); }
  };
  const keyOpts: KeyReadOpts & { commands: true } = { as, mini: m, input, commands: true }, dispatchOpts = { as, mini: m, cancel, input };
  let keyboardLine = opts.onKeyboardLine && !initial ? '' : undefined, submitted = false;
  let choice: string | undefined, submit: EdQueuedKey | undefined;
  try {
    if (opts.onChange) opts.onChange(mb.text);
    if (opts.onSelect) miniSelect(m, miniCandidates());
    opts.onOpen?.();
    while (!m.done) {
      const k = await nextKey(keyOpts);
      if (m.done) break;
      if (keyboardLine !== undefined && !submitted) {
        if (!keyOpts.event?.keyboard || keyOpts.event.resumed !== undefined || typeof k !== 'string') keyboardLine = undefined;
        else if (k === 'RET') submitted = true;
        else {
          const ch = keyChar(k);
          keyboardLine = ch && keyboardLine.length < 64 ? keyboardLine + ch : undefined;
        }
      } else if (submitted) keyboardLine = undefined;
      requireInputTarget(input, m);
      const before = mb.text;
      if (onConfirmedChoice && k !== MINI_RESUME) {
        const event = keyOpts.event;
        choice = event?.real && !event.noRecord && (k === 'RET' || k === 'C-j' || k === 'M-RET')
          ? (k === 'M-RET' ? before : miniCandidates()[m.index] ?? before) : undefined;
      }
      if (k === MINI_RESUME) {
        const action = m.action;
        if (E.mini === m && action?.input === before) requestMiniAction(action.kind);
      } else if (typeof k !== 'string' || !opts.onKey?.(k)) await dispatch(k, dispatchOpts, keyOpts.event);
      if (m.done) submit = k === 'RET' ? keyOpts.event : undefined;
      requireInputTarget(input, m);
      if (owner.mini === m && mb.text !== before) {
        m.action = undefined; m.held = undefined; m.lostSelection = false;
        m.index = miniIndex0(opts, mb.text); m.scroll = 0;
        if (opts.onChange) withFrame(owner, () => opts.onChange!(mb.text));
      }
      if (E.mini === m && !m.done && opts.onSelect) miniSelect(m, miniCandidates());
    }
    if ('error' in m.done) throw m.done.error;
  } finally {
    if (cancel) cancel.onCancel = null;
    E.depth--;
    if (owner.mini === m) owner.mini = null;
    m.action = undefined;
    if (owner === FS()) {
      E.current = owner.sel === win && inlineRunning?.view === saved.cur && inlineRunning.source === win?.buffer ? saved.cur :
        owner.sel === win && saved.cur === win?.buffer && E.buffers.includes(saved.cur) ? saved.cur : E.win!;
    }
    E.prefixArg = saved.prefix; E.thisCommand = saved.cmd; E.thisKeys = saved.keys; E.lastCommand = saved.last; owner.miniFlash = '';
    if (m.rankList) globalThis.EdPool?.unlist(m.rankList);
    try { opts.onExit?.(); } finally { hooks.miniExit?.(m); }
  }
  if (m.done.quit) L.quit(false);
  requireInputTarget(input);
  check?.();
  if (submitted && keyboardLine === m.done.value) opts.onKeyboardLine?.(keyboardLine);
  if (choice === m.done.value) onConfirmedChoice?.();
  // Submitted by a device RET in this frame and generation, as a command's fresh key would be.
  if (submit?.keyboard && submit.resumed === undefined && submit.frame === E.frame && submit.generation === selectionGeneration &&
      FS() === owner) opts.onFreshSubmit?.();
  if (operator) cursors?.recordPrompt(m.done.value);
  return m.done.value;
}
/* Minibuffer histories, one per completer kind as in Emacs (M-x, buffers, files...); the others share
   E.history. savehist (stack.ts) persists them. */
const histories = new Map<string, string[]>();
function historyFor(kind?: string) { if (!kind) return E.history; let h = histories.get(kind); if (!h) { h = []; histories.set(kind, h); } return h; }
/* Bounded per-kind usage, persisted by stack.ts. Usage boosts fuzzy scores, rather than
   making weak matches outrank strong ones unconditionally. */
const prescient: EdApi['prescient'] = { tick: 0, kinds: Object.create(null), save: null, limit: 300, bump: prescientBump };
L.defvar('prescient-history-length', 100, 'How many of the last chosen candidates of each kind receive a recency bonus.');
const histLen = () => Math.max(0, Number(L.get('prescient-history-length')) || 0);
/* Candidate -> rank among the last prescient-history-length choices of table K (0 is the newest). */
function prescientRecency(k: Record<string, [number, number]>) {
  const keys = Object.keys(k).sort((a, b) => k[b][1] - k[a][1]), out = new Map(), n = Math.min(keys.length, histLen());
  for (let i = 0; i < n; i++) out.set(keys[i], i);
  return out;
}
function prescientBump(state: EdPrescientState, kind: string, v: string) {
  const k = Object.hasOwn(state.kinds, kind) ? state.kinds[kind] : (state.kinds[kind] = Object.create(null));
  const e = Object.hasOwn(k, v) ? k[v] : (k[v] = [0, 0]);
  e[0]++; e[1] = ++state.tick;
  const keys = Object.keys(k);
  if (keys.length > prescient.limit) {
    /* Drop the least used and oldest entries outside the recent set first. */
    const recent = prescientRecency(k);
    keys.sort((a, b) => Number(recent.has(a)) - Number(recent.has(b)) || k[a][0] - k[b][0] || k[a][1] - k[b][1]);
    for (const x of keys.slice(0, keys.length >> 2)) if (x !== v) delete k[x];
  }
}
L.defvar('vertico-cycle', true, 'Non-#f lets the minibuffer highlight wrap from the last candidate to the first and back.');
L.defvar('vertico-resize', true, 'Non-#f shrinks the candidate list to the candidates; #f keeps it vertico-count rows tall.');
const ASYNC_MIN = 5000;
const miniField = (m: EdMini, text: string) => text.slice(miniPrefix(m, text).length);
const miniQuery = (m: EdMini, text: string) => m.opts.query ? m.opts.query(text) : miniField(m, text);
function miniUsage(kind: string | undefined) {
  if (!kind || !Object.hasOwn(prescient.kinds, kind)) return undefined;
  const table = prescient.kinds[kind], rec = prescientRecency(table), boost: Record<string, number> = Object.create(null);
  for (const c of Object.keys(table)) {
    const rank = rec.get(c);
    boost[c] = Math.min(12, 2.5 * Math.log2(1 + table[c][0])) + (rank === undefined ? 0 : 8 / (1 + rank / 4));
  }
  return boost;
}
function miniSelect(m: EdMini, candidates: string[]) {
  m.opts.onSelect?.(candidates[m.index] ?? null, E.minibuf.text);
}
function refreshMini() {
  const m = E.mini; if (!m) return;
  // Cache invalidation alone must not turn an old numeric index into a new selection.
  const input = E.minibuf.text;
  const key = m.cacheKey === input ? m.cache?.[m.index] : undefined;
  if (key !== undefined) m.held = { input, key };
  m.cache = null;
  try { miniCandidates(); }
  catch (error) {
    // A live producer can publish outside the recursive read, just like a matcher.
    m.done = { error };
    wakeUp();
  }
  scheduleRender();
}

/* Large pickers keep the candidate snapshot on one worker and coalesce newer input while it ranks. */
function miniCandidates(): string[] {
  const m = E.mini; if (!m || !m.completer) return [];
  const owner = FS();
  const q = E.minibuf.text;
  if (m.cache && m.cacheKey === q) return m.cache;
  if (m.pending) return [];
  const all = m.completer(q), query = miniQuery(m, q);
  const sourceOrder = !!(m.opts.keepOrder || m.opts.listOrder);
  // An unfiltered keepOrder list (such as grep hits) stays in the producer's order.
  const usage = m.opts.keepOrder && !query.trim() ? undefined : miniUsage(m.opts.kind);
  const install = (out: string[], highlights?: FuzzyRanks) => {
    if (m.held?.input === q) {
      m.index = out.indexOf(m.held.key);
      m.lostSelection = m.index < 0;
      m.scroll = Math.min(m.scroll, Math.max(0, m.index));
    }
    m.held = undefined;
    m.cache = out; m.cacheKey = q; m.highlights = highlights;
    if (out.length && m.index >= out.length) m.index = out.length - 1;
    miniSelect(m, out);
    return out;
  };
  if (sourceOrder && !query.trim() && (m.opts.incrementalRank || !usage) && m.opts.def === undefined && !m.opts.group) return install(all);
  if (m.rankKeys !== all) {
    if (m.rankList) globalThis.EdPool?.unlist(m.rankList);
    const label = m.opts.match || m.opts.label;
    m.rankKeys = all;
    const labels = label ? all.map(label) : all;
    m.rankList = { labels, keys: label ? all : undefined,
      display: m.opts.match && m.opts.label ? all.map(m.opts.label) : undefined,
      groups: m.opts.group ? Int32Array.from(all, m.opts.group) : undefined };
    let chars = 0;
    m.rankLarge = all.length >= ASYNC_MIN || labels.some(s => (chars += s.length) >= 128 * 1024);
  }
  const list = m.rankList!, options = { query, usage, def: m.opts.def, sourceOrder, exact: miniField(m, q), highlight: true };
  const ranked = (result: FuzzyRanks) => {
    const { indices } = result, out = new Array<string>(indices.length);
    for (let i = 0; i < indices.length; i++) out[i] = all[indices[i]];
    return install(out, result);
  };
  const p = m.rankLarge ? globalThis.EdPool?.rankAsync(list, options) : null;
  const incremental = !p && m.opts.incrementalRank && (m.rankLarge || !m.opts.group && all.length >= 512);
  if (!p && !incremental) return ranked(EdFuzzy.rankWithMarks(list, options));
  const waiting: string[] = [];
  m.cache = waiting; m.cacheKey = q;
  const publish = (result: FuzzyRanks | null) => {
    m.pending = null;
    if (owner.mini !== m || m.done || (owner instanceof Frame && !E.frames.includes(owner))) return;
    try {
      withFrame(owner, () => {
        if (owner.minibuf.text === q && m.cache === waiting) {
          if (result) ranked(result);
          else { m.rankKeys = null; install([]); owner.miniFlash = ' [Matching worker failed]'; }
        } else miniCandidates();
      });
    } catch (error) {
      // Publication runs outside readMini; wake that reader to unwind through its cleanup.
      m.done = { error };
    }
    if (owner instanceof Frame) owner._rkey = null;
    wakeUp();
    scheduleRender();
  };
  const current = () => owner.mini === m && !m.done && owner.minibuf.text === q && m.cache === waiting;
  m.pending = (p ?? EdFuzzy.rankIncremental(list, options, current)).then(publish, () => publish(null));
  return waiting;
}
function requestMiniAction(kind: EdMiniAction) {
  const m = E.mini; if (!m || m.done) return;
  const c = kind !== 'literal' && m.completer ? miniCandidates() : [];
  if (m.opts.beforeAction?.(kind, c)) { m.action = undefined; return; }
  if (kind !== 'literal' && m.pending) { m.action = { kind, input: E.minibuf.text }; return; }
  m.action = undefined;
  if (kind === 'accept' || kind === 'literal') acceptMini(m, c, kind === 'literal');
  else if (kind === 'insert' && m.index >= 0 && m.index < c.length) insertMiniCandidate(m, c[m.index]);
  else if (m.completer) completeMiniCandidates(m, c);
}
function recordChoice(v: string, history: string[], kind?: string) {
  if (!v) return;
  if (kind) { prescientBump(prescient, kind, v); prescient.save?.(kind, v); }
  if (history[0] !== v) { history.unshift(v); if (history.length > 100) history.length = 100; }
}
L.D('%record-completion!', 'KIND KEY', 'Record a committed completion in the named history and ranking.', ([k, v]: SchemeValue[]) => {
  const kind = L.S.str(k); recordChoice(L.S.str(v), historyFor(kind), kind); return false;
});
/* RET: take the highlighted candidate; with none highlighted, the input itself. */
function exitMini(inputOnly?: boolean) { requestMiniAction(inputOnly ? 'literal' : 'accept'); }
function acceptMini(m: EdMini, c: string[], inputOnly: boolean) {
  let v = E.minibuf.text;
  const has = (x: string) => m.completer!(x).includes(x.slice(miniPrefix(m, x).length));
  let selected = false;
  if (m.completer && !inputOnly) {
    if (m.index >= 0 && m.index < c.length) { v = miniPrefix(m, v) + c[m.index]; selected = true; }
    else if (m.lostSelection && (!v || !has(v))) { E.miniFlash = ' [Selection no longer available]'; return; }
    else if (m.opts.require && !has(v)) {
      if (v === '' && m.opts.def !== undefined) v = m.opts.def;
      else { E.miniFlash = c.length ? ' [Incomplete]' : ' [No match]'; return; }
    }
  }
  if (v === '' && m.opts.def !== undefined) v = m.opts.def;
  if (m.opts.require && m.completer && !selected && !has(v) && !(v === '' && m.opts.def !== undefined)) { E.miniFlash = ' [No match]'; return; }
  if (!m.opts.deferHistory) recordChoice(v, m.history, m.completer ? m.opts.kind : undefined);
  m.done = { value: v };
}
function miniMove(d: number, cycle = true) {
  const m = E.mini; if (!m || !m.completer) { historyMove(-d); return; }
  const c = miniCandidates(), min = m.opts.require ? 0 : -1, max = c.length - 1;
  if (m.pending) return;
  let i = m.index + d;
  /* vertico-cycle: past either end, come round to the other. Page moves (CYCLE #f) stop at the
     end, as vertico-scroll-down/up do. */
  if (cycle && truthy(L.get('vertico-cycle')) && max >= min && (i > max || i < min)) { const span = max - min + 1; i = ((i - min) % span + span) % span + min; }
  m.index = Math.max(min, Math.min(max, i));
}
function miniInsert() { requestMiniAction('insert'); }
function insertMiniCandidate(m: EdMini, c: string) {
  const t = miniPrefix(m, E.minibuf.text) + c;
  E.minibuf.text = t; E.minibuf.pt = t.length; m.cache = null;
}
function abortMini() {
  if (E.mini) { E.mini.action = undefined; E.mini.done = { quit: true }; wakeUp(); }
}
function completeMini() { requestMiniAction('complete'); }
function completeMiniCandidates(m: EdMini, c: string[]) {
  const mb = E.minibuf, pre = miniPrefix(m, mb.text), field = mb.text.slice(pre.length);
  if (m.index >= 0 && m.index < c.length && c.length > 1 && !c.every(x => x.startsWith(field))) { insertMiniCandidate(m, c[m.index]); return; }
  if (!c.length) { E.miniFlash = ' [No match]'; return; }
  if (c.length === 1) { mb.text = pre + c[0]; mb.pt = mb.rope.length; E.miniFlash = ' [Sole completion]'; return; }
  let p = c[0];
  for (const s of c) while (!s.startsWith(p)) p = p.slice(0, -1);
  if (p.length > field.length) { mb.text = pre + p; mb.pt = mb.rope.length; }
  /* In a path the next TAB takes the highlighted name, so a tree is walked with TAB alone. */
  else if (m.opts.boundary && m.index >= 0) insertMiniCandidate(m, c[m.index]);
  else E.miniFlash = c.includes(field) ? ' [Complete, but not unique]' : '';
}
function historyMove(d: number) {
  const m = E.mini; if (!m) return;
  const k = m.histIdx + d;
  if (k < -1 || k >= m.history.length) { E.miniFlash = d > 0 ? ' [Beginning of history]' : ' [End of history]'; return; }
  m.histIdx = k; const v = k < 0 ? '' : m.history[k]; E.minibuf.text = v; E.minibuf.pt = v.length;
}
async function readKeySeq(prompt: string) {
  const asked = askKeys(), as = asked instanceof Promise ? await asked : asked, owner = FS(), saved = owner.prompt;
  let shown: string | null = owner.prompt = prompt;
  // Put back the prompt it replaced unless another reader's is showing (or this one was already put back).
  const hide = () => { if (shown !== null && owner.prompt === shown) owner.prompt = saved; shown = null; };
  try {
    let seq = '';
    for (;;) {
      const k = await nextKey({ as, hide });
      seq = seq ? seq + ' ' + k : k;
      shown = owner.prompt = prompt + seq;
      if (lookupKey(seq, E.win) !== PREFIX) return seq;
    }
  } finally { hide(); }
}
const charChoices = new WeakMap<object, readonly (readonly [string, string])[]>();
async function readChar(prompt?: string, cancel?: EdPromptCancel, choices?: readonly (readonly [string, string])[], validate?: () => void,
    freshInputOnly = false, reader?: EdKeyReaderClass) {
  if (cancel?.cancelled) quietQuit();
  const asked = reader ? startKeyRead(reader) : askKeys(), as = asked instanceof Promise ? await asked : asked;
  if (cancel?.cancelled) quietQuit();
  const owner = FS(), saved = owner.prompt, mine = prompt || '';
  const prior = confirmation, token = freshInputOnly ? { frame: E.frame, generation: selectionGeneration,
    window: owner.sel, buffer: owner.sel?.buffer, validate } : undefined;
  owner.prompt = mine;
  if (choices) charChoices.set(owner, choices);
  if (cancel) cancel.onCancel = wakeUp;
  // Put back what it replaced, unless another reader has replaced it since (or it was already put back).
  let shown = true;
  const hide = () => {
    if (!shown) return;
    shown = false;
    if (owner.prompt === mine) owner.prompt = saved;
    if (token && confirmation === token) confirmation = prior;
    if (choices && charChoices.get(owner) === choices) charChoices.delete(owner);
  };
  try {
    const checkInput = validate && ((key: string) => { if (key !== 'C-g' && key !== 'ESC') validate(); });
    if (token) { render(); confirmation = token; }
    const k = await nextKey({ as, hide, cancel, checkInput, confirmation: token });
    if (token && confirmationToken(token.frame) !== token) changedConfirmation(token);
    if (k === 'C-g' || k === 'ESC') quietQuit();
    const ch = keyChar(k);
    if (ch === null) signal('user-error', 'Non-character input event: ' + k);
    return L.mkchar(ch!);
  } finally {
    hide();
    if (cancel) cancel.onCancel = null;
  }
}

/* ---------- annotations shown beside candidates, as marginalia does ---------- */
function firstLine(s?: string | null) { return (s || '').split('\n')[0]; }
function annotateCommand(name: string) {
  const f = L.fnOrNull(intern(name)); if (!f) return '';
  hooks.loadPrimitiveDocs?.(f);
  const keys = whereIs(intern(name));
  return (keys.length ? keys.slice(0, 2).join(', ') + '  ' : '') + firstLine(f.doc);
}
function annotateFunction(name: string) {
  const f = L.fnOrNull(intern(name));
  if (!f) return L.S.macros.has(name) ? 'macro' : '';
  hooks.loadPrimitiveDocs?.(f);
  return firstLine(f.doc);
}
function annotateVariable(name: string) { let v: SchemeValue; try { v = L.get(name); } catch (e) { return ''; } const s = v === undefined ? '' : pr(v, true); return (s.length > 40 ? s.slice(0, 40) + '…' : s) + (L.S.gdoc.get(name) ? '  ' + firstLine(L.S.gdoc.get(name)) : ''); }
function annotateBuffer(name: string) { const b = getBuffer(name); if (!b) return ''; return `${b.modified ? '*' : ' '}${b.readOnly ? '%' : ' '} ${String(b.rope.length).padStart(7)}  ${MODE_NAMES[b.mode] || b.mode}${b.file ? '  ' + b.file : ''}`; }
function annotateFile(name: string) {
  if (hooks.remoteFiles?.isPath(name)) return E.buffers.some(b => b.file === name) ? 'SSH (visiting)' : 'SSH';
  const v = Store.get(name), f = host.files && host.files.resolve ? host.files.resolve(name) : name; const b = E.buffers.find(x => x.file === f); return (v === null ? 'new' : String(v.length).padStart(7) + ' chars') + (b ? '  (visiting)' : '');
}

/* ---------- interactive specs ---------- */
const { commandNames, functionNames, variableNames, isCommand } = L;
const bufferNames = () => E.buffers.map(b => b.name).filter(n => !n.startsWith(' '));
function prefixNumeric(p: SchemeValue) {
  if (p === null || p === undefined || p === false) return 1;
  if (typeof p === 'number') return p;
  if (p === intern('-')) return -1;
  if (Array.isArray(p)) return p[0] as number;
  return 1;
}
function withDefault(prompt: string, def?: string) { return def ? prompt.replace(/:\s*$/, '') + ` (default ${def}): ` : prompt; }
const specCodes: Record<string, () => Promise<SchemeValue[]>> = {};
type BoundDebuggerCommand = () => SchemeValue | Promise<SchemeValue>;
type BindSelectedCommand = (def: SchemeValue, confirmed: boolean) => BoundDebuggerCommand | undefined;
async function specArgs(spec: string, selected?: (def: SchemeValue, confirmed: boolean) => void) {
  const out: SchemeValue[] = [];
  let s = spec;
  while (s && '*^@'.includes(s[0])) { if (s[0] === '*') checkRO(E.current); s = s.slice(1); }
  for (const item of (s || '').split('\n')) {
    if (!item) continue;
    if (item[0] === '<') {
      for (const m of item.matchAll(/<([^>]+)>/g)) {
        const h = specCodes[m[1]];
        if (!h) signal('error', 'Unsupported interactive code: <' + m[1] + '>');
        out.push(...await h());
      }
      continue;
    }
    const code = item[0], prompt = item.slice(1);
    switch (code) {
      case 'p': out.push(prefixNumeric(E.prefixArg)); break;
      case 'P': out.push(E.prefixArg === null ? false : E.prefixArg); break;
      case 'r': { const b = E.current; if (b.mark === null) signal('error', 'The mark is not set now, so there is no region'); out.push(Math.min(b.pt, b.mark!) + 1, Math.max(b.pt, b.mark!) + 1); break; }
      case 'd': out.push(E.current.pt + 1); break;
      case 'm': if (E.current.mark === null) signal('error', 'The mark is not set now'); out.push(E.current.mark! + 1); break;
      case 'i': out.push(false); break;
      case 's': case 'M': out.push(await readMini(prompt, '')); break;
      case 'n': { const v = await readMini(prompt, ''); const n = Number(v); if (v.trim() === '' || isNaN(n)) signal('error', 'Please enter a number.'); out.push(n); break; }
      case 'N': if (E.prefixArg !== null) out.push(prefixNumeric(E.prefixArg)); else { const v = await readMini(prompt, ''); out.push(Number(v) || 0); } break;
      case 'x': out.push(L.read(await readMini(prompt, ''))); break;
      case 'X': out.push(L.ev(L.read(await readMini(prompt, '')))); break;
      case 'C': {
        let confirmed = false;
        const def = intern(await readMini(prompt, '', commandNames, { require: true, kind: 'command', annotate: annotateCommand },
          selected && (() => { confirmed = true; })));
        selected?.(def, confirmed);
        out.push(def); break;
      }
      case 'a': out.push(intern(await readMini(prompt, '', functionNames, { require: true, kind: 'function', annotate: annotateFunction }))); break;
      case 'v': out.push(intern(await readMini(prompt, '', variableNames, { require: true, kind: 'variable', annotate: annotateVariable }))); break;
      case 'b': { const d = E.current.name; out.push(await readMini(withDefault(prompt, d), '', bufferNames, { require: true, def: d, kind: 'buffer', annotate: annotateBuffer })); break; }
      case 'B': { const d = otherBuffer().name; out.push(await readMini(withDefault(prompt, d), '', bufferNames, { def: d, kind: 'buffer', annotate: annotateBuffer })); break; }
      case 'f': case 'F': {
        const files = hooks.recentFiles ? hooks.recentFiles() : Store.list();
        out.push(await readMini(prompt, '', () => files, { require: code === 'f', kind: 'file', annotate: annotateFile, listOrder: true })); break;
      }
      case 'k': case 'K': out.push(await readKeySeq(prompt)); break;
      case 'c': out.push(await readChar(prompt)); break;
      default: signal('error', 'Unsupported interactive code: ' + code);
    }
  }
  return out;
}
/* Only Scheme command bodies/specs need slices. In particular don't turn a primitive
   command's synchronous return into a generator or make all commands blocking-I/O contexts. */
function commandProcedure(f: SchemeProcedure, args: SchemeValue[], canWait: boolean, lifecycle?: EdLifecycleIssue, key?: EdFreshKey) {
  if (canWait || L.S.mode === 'gen' && (f.scope || f.slicesCalls)) return runCooperativeCommand(f, args, canWait, undefined, lifecycle, key, 'owner');
  if (key) {
    const state = L.S.threadState!;
    freshKeys.set(state, key);
    try { return commandProcedure(f, args, canWait, lifecycle); } finally { freshKeys.delete(state); }
  }
  if (lifecycle) {
    const leave = lifecycle.bind(L.S.threadState!);
    try { return globalThis.Ed.callDirectCommand(f, args); } finally { leave(); }
  }
  if (!inBufferEditPlan() || ownsEditReplay()) return globalThis.Ed.callDirectCommand(f, args);
  const { threads } = editReplay!, thread = L.S.threadState!;
  threads.add(thread);
  try { return globalThis.Ed.callDirectCommand(f, args); } finally { threads.delete(thread); }
}
async function runCooperativeCommand(f: SchemeProcedure, args: SchemeValue[], canWait: boolean, owner?: 'background', lifecycle?: EdLifecycleIssue,
    key?: EdFreshKey, cls?: ThreadClass): Promise<SchemeValue> {
  const state = new L.S.ThreadState(L.cmdName(f));
  if (cls) threadClass.set(state, cls);
  if (key) freshKeys.set(state, key);
  try { return await driveCommandThread(state, f, args, canWait, owner, lifecycle); }
  finally { globalThis.Ed.finishLifecycleTask(state); }
}
async function driveCommandThread(state: SchemeThreadState, f: SchemeProcedure, args: SchemeValue[], canWait: boolean,
    owner?: 'background', lifecycle?: EdLifecycleIssue): Promise<SchemeValue> {
  const S = L.S, gen = S.applyG(f, args);
  state.canSuspend = canWait;
  lifecycle?.bind(state); // private thread; never reused by a subsequent command
  state.slicesOnly = !canWait;
  let value: unknown, rejected = false;
  // Avoid a timer turn in ordinary commands. Once a command is long enough to
  // notice, check for keyboard input frequently until it returns.
  if (S.mode === 'gen') state.sliceEnd = performance.now() + (owner ? 8 : 64);
  // An idle read owns its document lease, not the command that happened to be
  // waiting when its timer fired. Never lend it that command's replay authority.
  const target = !owner && inlineRunning && inlineRunning.view === E.current ? inlineRunning : null;
  let check = owner ? null : pendingFenceInput();
  const input = owner ? undefined : commandInput;
  const replay = !owner && inBufferEditPlan() ? editReplay : undefined;
  replay?.threads.add(state);
  const loops = keyLoops;
  let resumed = false, inputFailure: unknown;
  for (;;) {
    if (!inputFailure) try {
      requireInputTarget(input);
      if (replay) replay.pin.validate();
      if (target) { checkInlineTarget(target); if (inputBuffer() !== target.view) quietQuit(); }
      if (resumed) check?.();
    } catch (error) {
      if (!resumed) throw error;
      // Unwind the suspended Scheme reader before denying the command. The
      // cancellation still reaches the caller even if Scheme catches it.
      globalThis.Ed.cancelLifecycleTask?.(state);
      // Preserve the owner's actual refusal (including partially completed list saves).
      value = inputFailure = rejected && lifecycle?.savingProjection ? value : error;
      rejected = true;
    }
    resumed = true;
    const previous = S.switchTo(state);
    let step: IteratorResult<unknown, SchemeValue>;
    try {
      step = state.viewFrame && state.viewFrame !== (E.frame ?? E.implicit)
        ? withCommandFrame(state.viewFrame, () => rejected ? gen.throw(value) : gen.next(value))
        : rejected ? gen.throw(value) : gen.next(value);
    }
    finally { S.switchTo(previous); }
    if (step.done) {
      if (inputFailure) throw inputFailure;
      return step.value;
    }
    if (inputFailure && step.value instanceof S.Block) {
      value = inputFailure;
      rejected = true;
      continue;
    }
    if (step.value === S.PREEMPT) {
      await yieldCommand();
      value = owner || inputFailure || (input && !input()) ? undefined : takeCommandInterrupt(state);
      rejected = value !== undefined;
      // Another input opportunity within two 60 Hz frames, without paying a
      // host timer turn every 8 ms for the rest of a long calculation.
      state.sliceEnd = performance.now() + (owner ? 8 : 32);
    } else if (step.value instanceof S.Block) {
      if (!canWait) {
        value = new SchemeError('cannot-block', `Cannot wait here for ${step.value.what ?? 'this operation'}`, []);
        rejected = true;
        continue;
      }
      // A checked whole-source save can legitimately advance the displayed projection.
      // Only its own commit renews the lease, and only on the same live occurrence.
      const projection = lifecycle?.savingProjection && step.value.what === 'buffer-lifecycle-commit!' ? E.current : undefined;
      const window = projection && captureListWindow(projection), point = projection?.pt,
        occurrence = projection?.excerptList && listOccurrence(projection)?.id, excerpt = projection?.excerpt;
      try {
        value = await (owner ? step.value.promise : waitForCommand(step.value.promise, state, loops, input)); rejected = false;
        if (projection && window?.() && E.current === projection && point === projection.pt && excerpt === projection.excerpt &&
            (!projection.excerptList || listOccurrence(projection)?.id === occurrence)) check = pendingFenceInput();
      }
      catch (error) {
        if (L.isQuit(error)) globalThis.Ed.cancelLifecycleTask?.(state);
        value = error; rejected = true;
      }
    } else signal('error', 'Unexpected suspension in a cooperative command');
  }
}
/* Only a host that owns the wait starts a new thread. */
function callWithEditorIO(proc: SchemeValue, args: SchemeValue[], owner?: 'background') {
  return runCooperativeCommand(L.toFn(proc), args, true, owner, undefined, undefined, owner === 'background' || !E.running ? 'refused' : 'guest');
}

async function callInteractively(cmd: SchemeValue, discard?: EdKeyboardDiscard, bindSelected?: BindSelectedCommand,
    debugClose?: EdDebuggerClose) {
  requireLocalReplay(cmd);
  const f = L.toFn(cmd), previous = commandInput;
  const policy = L.prop(f, 'input-at-origin');
  const listSearch = !!E.current.excerptList && !!L.prop(f, 'list-search-display');
  const keysOnly = !!policy && policy === intern('key-snapshot');
  const input = keysOnly ? captureKeyOrigin() : policy || listSearch ?
    captureInputTarget(undefined, policy === intern('projection-dispatch'), listSearch, policy === intern('snapshot')) : undefined;
  debugClose?.check();
  const lifecycle = globalThis.Ed.beginLifecycleCommand?.(cmd, true, false, debugClose?.check, debugClose?.closed);
  if (!input && !previous) {
    const r = invokeInteractive(cmd, f, input, lifecycle, discard, bindSelected);
    return lifecycle?.end ? r.finally(lifecycle.end) : r;
  }
  const motion = L.prop(f, 'evil-motion-type') || L.prop(f, 'evil-text-object');
  const previousKeys = keyInput;
  if (keysOnly) keyInput = bothInputs(keyInput, input);
  commandInput = keysOnly ? undefined : input ?? (inBufferEditPlan() || motion ? previous : undefined);
  try { return await invokeInteractive(cmd, f, input, lifecycle, discard, bindSelected); }
  finally { commandInput = previous; keyInput = previousKeys; lifecycle?.end?.(); }
}
async function invokeInteractive(cmd: SchemeValue, f: SchemeProcedure, input?: InputTarget, lifecycle?: EdLifecycleIssue,
    discard?: EdKeyboardDiscard, bindSelected?: BindSelectedCommand) {
  const key = commandKey; commandKey = undefined;
  // A nested call can return control to an unfinished projection edit at its
  // first await. Check while its draft (and its authority to refuse) still exists.
  if (lifecycle?.savingProjection) lifecycle.check();
  const target = inlineRunning && inlineRunning.view === E.current ? inlineRunning : null;
  const listCheck = E.current.excerptList && pendingFenceInput();
  const occurrence = !target && E.current.excerpt && excerptCommands.get(E.current);
  const choosing = !target && cmd === intern('execute-extended-command') ? inlineTarget(E.current) : null;
  let spec = f.interactive as SchemeValue;
  if (spec === undefined) signal('wrong-type-argument', `${L.cmdName(cmd)} is not a command`);
  if (discard && f === Ed.keyboardEx?.command) {
    requireInputTarget(input);
    return Ed.keyboardEx.run(discard);
  }
  /* A command declared (:where 'server) runs in edwind (R4.27): the protocol client sends call{cmd, ctx}
     and the command loop goes on without waiting. */
  if (f.where === 'server' && hooks.serverCommand) return hooks.serverCommand(L.cmdName(cmd), f) as SchemeValue;
  const localAi = f.where === 'server' ? hooks.localAi : undefined;
  const initiatingFrame = localAi && E.frame;
  const canWait = !!L.prop(f, 'cooperative-command');
  let args: SchemeValue[];
  let selected: BoundDebuggerCommand | undefined;
  if (typeof spec === 'function' && (spec as SchemeProcedure).jsSpec) args = await (spec as () => Promise<SchemeValue[]>)();
  else {
    if (typeof spec === 'function') {
      spec = localAi ? localAi.run(spec as SchemeProcedure, []) : commandProcedure(spec as SchemeProcedure, [], canWait, lifecycle);
      if (spec && typeof (spec as Promise<SchemeValue>).then === 'function') spec = await spec;
    }
    if (typeof spec === 'string') args = await specArgs(spec, bindSelected && ((def, confirmed) => { selected = bindSelected(def, confirmed); }));
    else if (spec === false || spec === undefined || spec === L.UNSPEC) args = [];
    else args = arr(spec);
  }
  // Only language commands inherit a body target. Container pickers hold their
  // own origin, and a whole-file save may intentionally change the source.
  if (occurrence && (E.current !== occurrence.view || occurrence.generation !== selectionGeneration || occurrence.source.ver !== occurrence.ver ||
      selWin() !== occurrence.window || E.frame !== occurrence.frame || !E.buffers.includes(occurrence.view)) &&
      namedFenceCommand(occurrence, cmd)) {
    checkExcerptLocation(occurrence);
    if (E.current !== occurrence.view) denyExcerpt(occurrence.view, 'Fence command cancelled: its window changed');
  }
  /* A command that saves first waits for the formatters of format-on-save-mode (src/format.ts); what they
     came to is said after it. Null, at once, for every other command. */
  lifecycle?.doneReading(args);
  lifecycle?.check();
  const fos = hooks.formatOnSave ? hooks.formatOnSave(L.cmdName(cmd), args, lifecycle?.formatting) : null;
  const said = fos ? await fos : null;
  if (fos) lifecycle?.check();
  if (localAi && (E.frame !== initiatingFrame || !initiatingFrame || !E.frames.includes(initiatingFrame)))
    signal('quit', 'The calling editor frame closed or changed');
  listCheck?.();
  if (target) { checkInlineTarget(target); if (E.current !== target.view) quietQuit(); }
  if (choosing) checkInlineTarget(choosing);
  requireInputTarget(input);
  L.resetOps();
  if (selected) return selected();
  const r = localAi ? localAi.run(f, args) : commandProcedure(f, args, canWait, lifecycle, key);
  const v = r && typeof (r as Promise<SchemeValue>).then === 'function' ? await r : r;
  if (said) said();
  return v;
}
/* An operator whose work was done while reading its motion (surround) throws OpDone: not an error. */
const callInteractively0 = callInteractively;
async function callInteractivelySafe(cmd: SchemeValue, discard?: EdKeyboardDiscard, bindSelected?: BindSelectedCommand,
    debugClose?: EdDebuggerClose) {
  try { return await callInteractively0(cmd, discard, bindSelected, debugClose); }
  catch (e) { if (E.OpDone && e instanceof E.OpDone) return false; throw e; }
}

/* ---------- undo: the log describes edits; the tree describes how to reach retained states ---------- */
const snap = (b: EdBuffer): EdSnap => ({ ver: b.ver, pt: b.pt, mark: b.mark, modified: b.modified });
type LocalEdge = {
  mark: number | null; modified: boolean; ops: EdLogEntry[] | null;
  origin?: number; // where point was before the command that led here
  initialVersion?: number; // The original root can predate the first saved undo-node id.
  coalescedVersion?: number; // A coalesced edit changes the revision without changing this node's id.
  link?: WorkspaceLink;
  excerpt?: { view: EdBuffer['id']; occurrence?: number; command: SchemeValue; materialization?: EcMaterialization; boundaries?: Map<number, EcSpliceBoundary> };
  cursors?: { before: EdCursorSnapshot; after: EdCursorSnapshot };
  step?: SchemeValue; // of undoTogether
};
type LocalHistory = {
  tree: UndoTree<LocalEdge> | null; ver: number; typeRun: number;
  /** The person was told that the oldest steps go. */
  told?: boolean;
  saved: number | null; savedVer: number;
  lost: boolean; // there were steps before those of the tree
};
function emptyHistory(ver: number, savedVer: number, lost = false): LocalHistory {
  return { tree: null, ver, typeRun: 0, saved: null, savedVer, lost };
}
function atOldest(b: EdBuffer) {
  const h = (b as Buffer)._history;
  return `Already at oldest change${h?.lost || h?.tree?.trimmed ? '; the ones before it are no longer kept' : ''}`;
}
const SELF_INSERT_LIMIT = 20;
function clearUndo(b: EdBuffer) {
  checkedTransaction?.refuse('Cannot clear undo history inside a checked change hook');
  if (b.excerpt || b.excerptList) return;
  b.pendingUndo = null;
  // Forget undo branches, not the owning store's acceptance of these exact bytes.
  (b as Buffer)._history = emptyHistory(b.ver, atSavedRevision(b) ? b.ver : -1);
}
function historyAt(b: Buffer, base: EdSnap) {
  let h = b._history;
  if (!h || h.ver !== base.ver) {
    h = b._history = emptyHistory(base.ver, h?.savedVer ?? -1, h && (h.lost || !!h.tree && (h.tree.trimmed || !!h.tree.current.parent)));
  }
  h.tree ??= new EdUndoTree<LocalEdge>({ mark: base.mark, modified: base.modified && h.savedVer !== base.ver, ops: null, initialVersion: base.ver }, e => {
    e.ops = null; e.cursors = undefined; e.link = undefined;
  });
  return h;
}
function recordUndo(b: EdBuffer, before: EdSnap, coalesce: boolean, excerpt?: LocalEdge['excerpt'], end?: EdSnap, step?: SchemeValue) {
  checkedTransaction?.refuse('Cannot change undo history inside a checked change hook');
  if (b.excerpt || b.excerptList) return;
  finishSideEdit(b, before);
  const scope = cursorUndoScope.get(b);
  // What the running command changed before this step.
  if (scope && unrecorded(b, scope).ver < before.ver)
    recordUndo(b, { ...scope, cursorEdits: undefined, cursorUnits: undefined }, false, undefined, before);
  const at = end ?? b, whole = before, prior = (b as Buffer)._history;
  before = unrecorded(b, before);
  const n = at.ver - before.ver, last = b.log.length - (b.ver - at.ver);
  if (n <= 0) return;
  const captured = before.cursorEdits;
  if (!captured && (n > last || b.log[last - n].v !== before.ver + 1)) {
    clearUndo(b);
    (b as Buffer)._history!.lost = true;
    return message(`${b.name}: this change was too large to keep for undo; earlier changes cannot be undone either`);
  }
  const h = prior?.tree && prior.ver === before.ver ? prior : historyAt(b as Buffer, before);
  const tree = h.tree!, node = tree.current;
  let ops: EdLogEntry[];
  const joins = step === undefined ? coalesce && h.typeRun < SELF_INSERT_LIMIT : node.data.step === step;
  if (joins && !captured && !node.data.link && !node.data.excerpt && !node.data.cursors && node.data.ops && node.data.ops[0]?.o !== 'disk' &&
      !node.children.length && node.id !== h.saved) {
    h.typeRun++;
    ops = node.data.ops;
    node.data.coalescedVersion = at.ver;
    node.data.mark = b.mark;
    node.data.modified = b.modified;
  } else {
    h.typeRun = timerActive || excerpt ? SELF_INSERT_LIMIT : 0;
    if (before === whole) {
      node.data.mark = before.mark;
      node.data.modified = before.modified && h.savedVer !== before.ver;
    }
    ops = captured ?? [];
    const after = before.cursors && (end ? end.cursors : globalThis.EdCursors?.snapshot(b, before.cursors.window));
    tree.append({ mark: at.mark, modified: at.modified, ops, excerpt, origin: before.pt, step,
      cursors: before.cursors && after ? { before: before.cursors, after } : undefined }, timerActive ? undefined : E.macroRun);
  }
  let units = before.cursorUnits ?? 0;
  if (!captured) for (let i = last - n; i < last; i++) { const e = b.log[i]; ops.push(e); units = undoEntryUnits(units, e); }
  tree.addWeight(units);
  if (tree.trimmed && !h.told && b === E.current) {
    h.told = true;
    message(`${b.name}: the oldest changes can no longer be undone; only the latest ones are kept`);
  }
  h.ver = at.ver;
  if (h.savedVer === at.ver) h.saved = tree.current.id;
}
/* Background results may target a buffer other than the one in the command/undo scope. */
function applyBackgroundEdit(b: EdBuffer, s: number, e: number, text: string) {
  checkRO(b);
  const before = b !== E.current && !E.suppressUndo && !b.shared ? snap(b) : null;
  editText(b, s, e - s, text);
  b.modified = true;
  if (before) recordUndo(b, before, false);
}
/* A single undo transaction, including when the target of a command is in another window. */
function applyBackgroundEdits(b: EdBuffer, ops: EdEditOp[]) {
  checkRO(b);
  const record = b !== E.current && !E.suppressUndo && !b.shared;
  if (record) flushPendingUndo(b);
  const before = record ? snap(b) : null, pin = b.pin;
  if (before) b.pin = Math.min(pin, before.ver);
  try {
    if (applyOps(b, ops).length) {
      b.modified = true;
      if (before) recordUndo(b, before, false);
    }
  } finally {
    if (before) b.pin = pin;
  }
}
/* Run FN. What it changes in B goes into the undo step of the last run with the same STEP, unless something else has changed B
   since: an answer that comes in pieces is one step. */
function undoTogether<T>(b: EdBuffer, step: SchemeValue, fn: () => T): T {
  if (b.shared) {
    const outer = E.undoStep;
    E.undoStep = step;
    try { return fn(); } finally { E.undoStep = outer; hooks.endInsertGroup?.(b); }
  }
  if (E.suppressUndo) return fn();
  flushPendingUndo(b);
  finishSideEdit(b);
  const before = snap(b), pin = b.pin;
  b.pin = Math.min(pin, before.ver);
  try { return fn(); }
  finally {
    if (changedSince(b, before.ver)) { recordUndo(b, before, false, undefined, undefined, step); endTypeRun(b); }
    else advanceNeutralHistory(b, before);
    b.pin = pin;
  }
}
function advanceNeutralHistory(b: EdBuffer, before: EdSnap, ver = b.ver) {
  const h = (b as Buffer)._history;
  if (!h || h.ver !== before.ver || h.ver === ver) return;
  h.ver = ver;
  if (h.savedVer === before.ver) h.savedVer = ver;
}
function flushPendingUndo(b: EdBuffer) {
  checkedTransaction?.refuse('Cannot move undo history inside a checked change hook');
  const p = b.pendingUndo; b.pendingUndo = null;
  if (!p) return;
  const from = unrecorded(b, p);
  if (changedSince(b, from.ver)) recordUndo(b, from, false);
  else advanceNeutralHistory(b, from);
}
/* BEFORE, or a later place up to which the change since has steps, or is to have none: a reset, a save, an undo or a timer
   came in the middle of the command. */
function unrecorded(b: EdBuffer, before: EdSnap): EdSnap {
  const h = (b as Buffer)._history;
  return !h || h.ver <= before.ver ? before :
    { ...before, ver: h.ver, modified: h.savedVer !== h.ver, cursors: undefined, cursorEdits: undefined, cursorUnits: undefined };
}
const UNDO_INSIDE = 'Cannot undo inside a command that has already changed the text';
function localTree(b: EdBuffer) {
  checkedTransaction?.refuse('Cannot access undo history inside a checked change hook');
  if (b.excerpt) denyExcerpt(b, `History belongs to the source. ${visitSource(b)}`);
  if (b.excerptList) {
    const source = listOccurrence(b)?.source;
    return signal('user-error', source ? `History belongs to ${source.name}. Visit the source to browse it.` :
      'History belongs to the source under point. Visit a source to browse it.');
  }
  flushPendingUndo(b);
  finishSideEdit(b);
  const known = (b as Buffer)._history;
  if (undoFloor(b) < b.ver && known?.ver !== b.ver) signal('user-error', UNDO_INSIDE);
  const h = known?.tree && known.ver === b.ver ? known : historyAt(b as Buffer, snap(b));
  return { h, tree: h.tree! };
}
type LocalMove = { entry: EdLogEntry; undo: boolean };
type LocalListHistoryMove = { tree: UndoTree<LocalEdge>; from: UndoNode<LocalEdge>; to: UndoNode<LocalEdge>; undo: boolean };
type CheckedListCheckout = { rope: EdRopeWindow; occurrence: number };
function localPath(tree: UndoTree<LocalEdge>, to: UndoNode<LocalEdge>) {
  const { up, down } = tree.path(to), ops: LocalMove[] = [];
  for (const n of up) {
    const entries = n.data.ops!;
    for (let i = entries.length - 1; i >= 0; i--) ops.push({ entry: entries[i], undo: true });
  }
  for (const n of down) for (const entry of n.data.ops!) ops.push({ entry, undo: false });
  return { up, down, ops };
}
/* A checkout in the source can preserve an intentional list deletion too,
   but only when this entire replay is provably from one still-live occurrence. */
function replayListOccurrence(b: EdBuffer, up: UndoNode<LocalEdge>[], down: UndoNode<LocalEdge>[], ops: LocalMove[]) {
  const tag = (up[0] ?? down[0]).data.excerpt;
  if (tag?.occurrence === undefined) return;
  const { occurrence: id, view } = tag;
  const other = (n: UndoNode<LocalEdge>) => n.data.excerpt?.occurrence !== id;
  if (up.some(other) || down.some(other)) return;
  const occ = E.buffers.find(v => v.id === view)?.excerptList?.occurrence(id);
  if (!occ || occ.source !== b) return;
  let end = occ.end;
  for (const { entry: e, undo } of ops) {
    const del = (undo ? e.ins : e.del).length, ins = (undo ? e.del : e.ins).length;
    if (e.pos < occ.start || e.pos + del > end) return;
    end += ins - del;
  }
  return id;
}
function checkoutLinked(link: WorkspaceLink, undo: boolean, abort?: { readonly aborted: boolean }) {
  const replay = new Map<EdBuffer, LocalMove[]>();
  const members = link.map(({ buffer, name, node: id }) => {
    const b = buffer.deref(), h = (b as Buffer | undefined)?._history, tree = h?.tree;
    const conflict = (): never => signal('user-error', `Cannot ${undo ? 'undo' : 'redo'} linked edit: ${name} has changed or its history is unavailable`);
    if (!b || !bufferLive(b) || !h || !tree || h.ver !== b.ver || b.shared || b.readOnly || b.fileFormat?.binary) return conflict();
    let node: UndoNode<LocalEdge>;
    try { node = tree.get(id); } catch { return conflict(); }
    const parent = node.parent;
    if (!parent || !node.data.ops || node.data.link !== link) return conflict();
    const from = undo ? node : parent, to = undo ? parent : node, version = b.ver;
    const check = () => {
      if (!bufferLive(b) || b.readOnly || b.shared || b.fileFormat?.binary || (b as Buffer)._history !== h ||
          tree.current !== from || b.ver !== version || b.pendingUndo && b.pendingUndo.ver !== version)
        conflict();
      if (abort?.aborted) L.quit(true);
    };
    check();
    const moves = (undo ? node.data.ops.slice().reverse() : node.data.ops).map(entry => ({ entry, undo }));
    replay.set(b, moves);
    // History retains the exact sequential operations, including hook edits
    // and their marker records. Do not normalize these as new document rows.
    const ops = moves.map(({ entry: e }): EdAppliedOp => undo ? [e.pos, e.ins, e.del] : [e.pos, e.del, e.ins]);
    let first = b.rope.length, last = 0, delta = 0;
    for (const [p, del, ins] of ops) {
      first = Math.min(first, p); last = Math.max(last, p + del.length - delta); delta += ins.length - del.length;
    }
    const plan: WorkspacePlan = { b, ops, changed: true, first, last, check() {
      check();
      if (planHitsReadOnlyText(b, ops)) signal('text-read-only', `${name}: linked edit touches read-only text`);
      if (b.restriction) {
        const { s, e } = b.restriction; let hi = e;
        for (const [p, del, ins] of ops) {
          if (p < s || p + del.length > hi) signal('user-error', `${name}: linked edit leaves the narrowed buffer`);
          hi += ins.length - del.length;
        }
      }
    } };
    plan.check();
    return { plan, check, move() {
      tree.move(to); h.ver = b.ver; h.typeRun = 0;
      b.modified = h.saved === null ? to.data.modified : h.saved !== to.id;
      b.mark = to.data.mark; b.pt = Math.min(b.rope.length, plan.first);
      const cursors = node.data.cursors?.[undo ? 'before' : 'after'];
      if (cursors) globalThis.EdCursors?.restore(b, cursors);
    } };
  });
  publishWorkspace(members.map(m => m.plan), () => { for (const m of members) m.check(); }, undefined, replay,
    () => { for (const m of members) m.move(); });
}
/* The first character that differs since OLD at S became NOW in the text R; text only put back or only taken out is where it was. */
function firstChange(r: Rope, s: number, old: string, now: string) {
  const grown = now.length - old.length, end = old && now ? Math.min(r.length, r.length - grown) : s;
  let p = s;
  while (p < end && (p < s + old.length ? old.charCodeAt(p - s) : r.charCodeAt(p + grown)) === r.charCodeAt(p)) p++;
  return excerptGap(r, p) ? p : p - 1;
}
/* Where the undo of a change from S to E puts point: back at ORIGIN, where it was before the command, if that is on a
   line of the change or next to one; else at the change itself, so that one out of sight is shown. */
function undoPoint(b: EdBuffer, origin: number | undefined, change: number, s: number, e: number) {
  const r = b.rope;
  if (origin === undefined || origin > r.length) return Math.min(change, r.length);
  const line = r.lineOf(origin), last = r.lineOf(e > s && r.at(e - 1) === '\n' ? e - 1 : e);
  return line >= r.lineOf(s) - 1 && line <= last + 1 ? origin : Math.min(change, r.length);
}
/* The command makes no step of a move through a shared history. A timer's edits in other texts keep theirs. */
function movedHistory() { if (!timerActive) E.noUndo = true; }
/* Where the undo or redo of NODE's step alone, the last one of several, puts point. */
function lastStepPoint(b: EdBuffer, node: UndoNode<LocalEdge>, undo: boolean) {
  const r = b.rope, back = undo ? node.data.ops! : node.data.ops!.toReversed();
  let s = Infinity, rest = Infinity;
  for (const e of back) { s = Math.min(s, e.pos); rest = Math.min(rest, e.len - e.pos - e.ins.length); }
  const e = r.length - rest, now = r.slice(s, e), was = new globalThis.Rope(now);
  for (const op of back) was.splice(op.pos - s, (undo ? op.del : op.ins).length, undo ? op.ins : op.del);
  const old = was.toString();
  return undoPoint(b, undo ? node.data.origin : undefined, old === now ? s : firstChange(r, s, old, now), s, e);
}
function checkoutLocal(b: EdBuffer, id: number, draft?: EcExcerptDraft | CheckedListCheckout, abort?: { readonly aborted: boolean }, macro = false) {
  checkReplayWrite(b);
  const { h, tree } = localTree(b), to = tree.get(id);
  if (to === tree.current) return;
  checkRO(b);
  const { up, down, ops } = localPath(tree, to), r = b.rope, oldLen = r.length;
  const linked = up.find(n => n.data.link) ?? down.find(n => n.data.link);
  if (linked) {
    if (draft || up.length + down.length !== 1)
      return signal('user-error', 'Visit a source buffer and undo or redo the linked workspace edit one step at a time');
    return checkoutLinked(linked.data.link!, !!up.length, abort);
  }
  if (!ops.length) return;
  const hadOwnerFolds = !!b._ownerFolds;
  let pre = Infinity, suf = Infinity;
  for (const { entry: e } of ops) {
    pre = Math.min(pre, e.pos);
    suf = Math.min(suf, e.len - e.pos - e.ins.length);
  }
  const oldMid = r.slice(pre, oldLen - suf);
  let text: string;
  const draftRope = draft && ('occurrence' in draft ? draft.rope : draft.body.rope);
  if (draftRope) text = draftRope.slice(pre, draftRope.length - suf);
  else {
    const mid = new globalThis.Rope(oldMid);
    for (const { entry: e, undo } of ops) mid.splice(e.pos - pre, (undo ? e.ins : e.del).length, undo ? e.del : e.ins);
    text = mid.toString();
    if (text !== oldMid && changeHooks()) {
      const ver = b.ver;
      runChangeHook(b, 'before-change-functions', [pre + 1, pre + oldMid.length + 1]);
      if (b.ver !== ver) signal('user-error', 'A change hook modified the buffer before undo');
    }
  }
  if (abort?.aborted) L.quit(true); // A before-change hook can deliver quit before the first replayed edit.
  // An attached view needs the actual replay to rebase its anchors. Ordinary
  // buffers still change the combined span once.
  const out: EdAppliedOp[] | null = draft || sourceExcerpts.has(b) || globalThis.EdExcerptLists?.has(b) ? [] : null;
  const occurrence = draft && 'occurrence' in draft ? draft.occurrence : out ? replayListOccurrence(b, up, down, ops) : undefined;
  for (const { entry: e, undo } of ops) {
    const del = undo ? e.ins : e.del, ins = undo ? e.del : e.ins;
    if (out && (del || ins)) {
      r.splice(e.pos, del.length, ins);
      logEdit(b as Buffer, e.pos, del, ins, true);
      out.push([e.pos, del, ins]);
    }
    replayMarkers(b, e, undo);
  }
  if (out) {
    excerptReplayBatches.set(out, ops);
    if (occurrence !== undefined) globalThis.EdExcerptLists.authorize(out, occurrence);
  }
  let point = pre;
  if (text !== oldMid) {
    if (!out) ropeEdit(b, pre, oldMid.length, text);
    point = firstChange(r, pre, oldMid, text);
  }
  giveBackProperties(b, ops.map(({ entry: e, undo }) => undo ? [e.pos, e.ins, e.del] : [e.pos, e.del, e.ins]), i => ops[i]);
  for (const n of up) tree.move(n.parent!);
  for (const n of down) tree.move(n);
  h.ver = b.ver; h.typeRun = 0;
  b.modified = h.saved === null ? to.data.modified : h.saved !== to.id;
  b.pt = macro ? lastStepPoint(b, up.at(-1) ?? down.at(-1)!, !!up.length)
    : undoPoint(b, !down.length && up.length === 1 ? up[0].data.origin : undefined, point, pre, r.length - suf);
  b.mark = to.data.mark === null ? null : Math.min(to.data.mark, r.length);
  for (const m of b.markers) if (m.pos !== null && m.pos > r.length) m.pos = r.length;
  const cursors = down.at(-1)?.data.cursors?.after ?? (!down.length ? up.at(-1)?.data.cursors?.before : undefined);
  if (cursors) globalThis.EdCursors?.restore(b, cursors);
  // The replay is already represented by the tree move. Any edits from its
  // notifications are a new change at the destination, not part of that move.
  const before = snap(b), pin = b.pin;
  b.pin = Math.min(pin, before.ver);
  try {
    if (draft) publishCheckedSource(b, out!, pre, oldLen - suf, r.length - suf);
    else {
      globalThis.EdCursors?.edited(b);
      if (out?.length) {
        hooks.edited?.(b, out.length === 1 ? b.log.at(-1) ?? null : null, { ops: out, ver: before.ver });
        hooks.excerptChanged?.(b, out);
      }
      if (text !== oldMid && changeHooks()) runChangeHook(b, 'after-change-functions', [pre + 1, pre + text.length + 1, oldMid.length]);
      if (out || hadOwnerFolds) scheduleRender();
    }
  } finally {
    if (out) excerptReplayBatches.delete(out);
    if (changedSince(b, before.ver)) recordUndo(b, before, false);
    else advanceNeutralHistory(b, before);
    b.pin = pin;
  }
}
type MappedEdge = NonNullable<LocalEdge['excerpt']>;
// Only structural permissions, never a second history or a copy of the text.
// Losing this bounded hint makes a boundary replay refuse, not guess.
const guardedEdges = new WeakMap<EdBuffer, Map<string | number, MappedEdge>>();
function rememberGuardedEdge(source: EdBuffer, g: string, edge: MappedEdge) {
  let edges = guardedEdges.get(source);
  if (!edges) guardedEdges.set(source, edges = new Map());
  if (edges.size >= 128) edges.delete(edges.keys().next().value!);
  edges.set(g, edge);
}
function guardedHistory(c: EcExcerptCommand | EcListCommand, undo: boolean, branch?: number) {
  if (!hooks.planGuardedHistory || c.draft?.ops.length || c.sharedHistory)
    return signal('user-error', `${c.source.name}: shared history requires a single undo or redo command.`);
  checkSharedPin(c);
  c.historyUndo = undo;
  return hooks.planGuardedHistory(c.source, undo, branch);
}
function stageListHistory(c: EcListCommand, undo: boolean, branch?: number) {
  const d = c.draft ?? beginListDraft(c), previous = d.move, { source, occ } = c;
  if (source.shared) {
    const h = guardedHistory(c, undo, branch), edge = guardedEdges.get(source)?.get(h.g);
    const own = edge?.occurrence === occ.id && edge.view === c.view.id;
    for (const [pos, del, ins] of h.ops) {
      if (!own && ins && (pos <= occ.lo || pos + del.length >= occ.hi + d.rope.length - c.rope.length))
        return denyList(c.view, 'History may recover text outside this occurrence; visit the source.');
      stageListOps(c, [[pos + occ.base - occ.start, del, ins]]);
    }
    c.sharedHistory = h;
    return;
  }
  if (previous ? previous.undo !== undo : d.ops.length)
    return signal('user-error', `Cannot mix different edits with undo or redo in ${source.name}.`);
  const tree = previous?.tree ?? localTree(source).tree, current = previous?.to ?? tree.current;
  const node = undo ? current.parent : branch === undefined ? current.preferred : current.children[branch - 1];
  if (!node) {
    const why = undo ? atOldest(source) : branch === undefined ? 'Already at newest change' : 'No such redo branch';
    return signal('user-error', `${why} in ${source.name}.`);
  }
  const entries = (undo ? current : node).data.ops!, ops: EdEditOp[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[undo ? entries.length - i - 1 : i];
    ops.push([occ.base + e.pos - occ.start, undo ? e.ins : e.del, undo ? e.del : e.ins]);
  }
  d.move = { tree, from: previous?.from ?? current, to: node, undo };
  stageListOps(c, ops, undefined, entries);
}
function checkoutListHistory(c: EcListCommand, d: EcListDraft) {
  const { tree, from, to, undo } = d.move!, { source, occ } = c;
  if (localTree(source).tree !== tree || tree.current !== from)
    return signal('user-error', `The history of ${source.name} changed during this command.`);
  checkoutLocal(source, to.id, { rope: d.rope, occurrence: occ.id });
  message(`${undo ? 'Undo' : 'Redo'} in ${source.name}`);
}
function stageExcerptHistory(c: EcExcerptCommand, undo: boolean, branch?: number) {
  if (c.draft) checkedExcerpt(c);
  const d = c.draft ?? beginExcerptDraft(c), b = c.view, source = c.source;
  const previous = d.move, shared = source.shared ? guardedHistory(c, undo, branch) : undefined;
  const tree = shared ? undefined : previous?.tree ?? localTree(source).tree;
  if (previous ? previous.undo !== undo : d.ops.length)
    return denyExcerpt(b, `Cannot mix different edits with fence undo or redo. ${visitSource(b)}`);
  let entries: EdLogEntry[] | undefined, edge: MappedEdge | undefined;
  if (tree) {
    const current = previous?.to ?? tree.current;
    const node = undo ? current.parent : branch === undefined ? current.preferred : current.children[branch - 1];
    if (!node) return denyExcerpt(b, `${undo ? atOldest(source) : branch === undefined ? 'Already at newest change' : 'No such redo branch'}. ${visitSource(b)}`);
    const data = (undo ? current : node).data;
    entries = data.ops!; edge = data.excerpt;
    d.move = { tree, from: previous?.from ?? current, to: node, undo };
  } else {
    edge = guardedEdges.get(source)?.get(shared!.g);
    c.sharedHistory = shared;
  }
  const { materialization, boundaries } = edge ?? {};
  const old = d.body, first = d.ops.length, replay: EcExcerptReplay[] = [];
  let lo = b.restriction?.s ?? 0, hi = b.restriction?.e ?? excerptLength(old);
  const count = entries?.length ?? shared!.ops.length;
  for (let i = 0; i < count; i++) {
    const index = undo ? count - i - 1 : i, e = entries?.[index];
    const [pos, del, ins] = e ? [e.pos, undo ? e.ins : e.del, undo ? e.del : e.ins] as const : shared!.ops[i];
    // Only the splice which materialized this fence can replay its separator.
    const term = materialization?.op === index && materialization.open === d.bounds.open ? materialization.terminator : '';
    const body = d.body, bodyDel = del.length - (undo ? term.length : 0), bodyIns = ins.length - (undo ? 0 : term.length);
    const boundary = boundaries?.get(index), rowStarts = boundary === 'row-starts';
    const prefix = rowStarts ? undefined : boundary, before = prefix?.[undo ? 1 : 0] ?? 0, after = prefix?.[undo ? 0 : 1] ?? 0;
    const locate = rowStarts ? excerptRowLogical : excerptLogical;
    const onlyPrefix = prefix && bodyDel === before && bodyIns === after;
    const from = locate(body, pos + before);
    const to = locate(body, pos + bodyDel);
    const outside = `The source undo group extends outside the accessible fence body. ${visitSource(b)}`;
    if (pos < body.start || from === null || to === null || from > to || (!onlyPrefix && (from < lo || to > hi)) ||
        (term ? pos !== body.start || (undo ? d.terminator !== term || pos + del.length !== d.close
                                            : !!d.terminator || pos !== d.close) : !d.terminator && !!ins))
      return denyExcerpt(b, outside);
    const indexBefore = d.ops.length;
    stageSourceSplice(c, d, pos, del, ins);
    if (term) d.terminator = undo ? '' : term;
    refreshExcerptDraft(c, d, indexBefore);
    const newFrom = locate(d.body, pos + after);
    const newTo = locate(d.body, pos + bodyIns);
    if (newFrom !== from || newTo === null || newTo < newFrom) return denyExcerpt(b, outside);
    if (d.ops.length !== indexBefore) {
      if (e) replay.push(excerptReplayStep(b, e, undo, d.bounds.openToken));
      const shift = globalThis.EdOT.shiftMarker;
      lo = shift(lo, 'before', from, to - from, newTo - from);
      hi = shift(hi, 'after', from, to - from, newTo - from);
    }
  }
  const next = parseExcerptDraft(c, d);
  if (next.end !== d.body.end || next.terminator !== d.terminator)
    return denyExcerpt(b, `Edit would change the structural line ending. ${visitSource(b)}`);
  rebaseExcerptCoordinates(b, old, d.body, d.ops.slice(first), entries ? replay : undefined);
  if (entries) (d.replay ??= []).push(...replay);
  invalidateExcerptSyntax(b);
}
function keepSharedInput(text: string) {
  if (!text) return '';
  let name = '*Refused shared input*';
  for (let i = 2; getBuffer(name); i++) name = `*Refused shared input*<${i}>`;
  const copy = new Buffer(name); copy.rope.reset(text); copy.readOnly = true; registerBuffer(copy);
  return ` Input kept in ${name}.`;
}
// Keep prepared text private until the sender receives the sequenced source edit.
// On a focus change the source still receives it, but no stale caret/marks/effects
// are installed. A reply is never permission to apply the plan locally.
function submitMapped(c: EcExcerptCommand | EcListCommand, d: EcExcerptDraft | EcListDraft, interactive: boolean,
    edge: MappedEdge, install: () => void): Promise<void> {
  const { source, view: b, window, guard } = c;
  if (!interactive || !window || !guard || !hooks.commitGuarded)
    return signal('user-error', `${source.name}: a shared edit needs an interactive command in its selected window.`);
  if (c.sharedHistory && (c.sharedHistory.ops.length !== d.ops.length ||
      c.sharedHistory.ops.some(([p, del, ins], i) => p !== d.ops[i][0] || del !== d.ops[i][1] || ins !== d.ops[i][2])))
    return signal('user-error', `${source.name}: mapped replay differs from the shared history group.`);
  const evilState = b.evilState;
  const resume = excerptCoordinateBackup({ view: b, pt: b.pt, mark: b.mark, active: b.markActive, visual: b.visual });
  const bindings: DraftMarkerBindings = new Map();
  for (const m of d.markerBindings?.keys() ?? [])
    bindings.set(m, { buffer: m.buffer, pos: m.pos, dead: m.dead, binding: m.binding, ver: m.buffer?.ver });
  if ('occ' in c) discardListDraft(c); else discardExcerptDraft(c);
  b.evilState = c.evilState;
  const restriction = b.restriction, sourceRestriction = source.restriction, s = restriction?.s, e = restriction?.e;
  const point = b.pt, sourcePoint = source.pt, inline = inlineFacades.has(b);
  c.sealed = true;
  const pending = `${source.name}: shared edit pending`;
  E.echo = pending; scheduleRender();
  const pin = awaitingInput = sharedInputPin(source, b, window, 'occ' in c ? c.occ.id : undefined);
  const pendingEdit = hooks.commitGuarded(source, guard, d.ops, c.sharedHistory, group => {
    if (c.failed || c.ver !== source.ver || c.viewVer !== b.ver || c.rope !== source.rope ||
        c.generation !== selectionGeneration || c.frame !== E.frame || window !== selWin() ||
        window.buffer !== (inline ? source : b) || E.current !== b || b.pt !== point || inline && source.pt !== sourcePoint ||
        b.evilState !== c.evilState ||
        b.restriction !== restriction || restriction?.s !== s || restriction?.e !== e || source.restriction !== sourceRestriction ||
        ('occ' in c ? !b.excerptList?.occurrence(c.occ.id) : !excerptBounds(b))) return false;
    restoreDraftMarkers(b, bindings);
    resume();
    b.evilState = evilState;
    const origin = c.sharedHistory ? guardedEdges.get(source)?.get(c.sharedHistory.g) : edge;
    if (origin) rememberGuardedEdge(source, group, origin);
    install();
    c.delivered = source.ver;
    pin.ver = source.ver;
    return true;
  }).then(() => {
    if (c.delivered !== source.ver) { c.failed = true; pin.ver = -1; } // snapshot/ordinary delivery
    if (E.echo === pending) E.echo = '';
    if (c.sharedHistory) message(`${c.historyUndo ? 'Undo' : 'Redo'} in ${source.name}`);
  }, (err: unknown) => {
    pin.ver = -1;
    // Keep the proposed insertion(s) for inspection/copy, never retry at a new base.
    const recover = keepSharedInput(d.ops.map(op => op[2]).join(''));
    return signal('user-error', `${err instanceof Error ? err.message : String(err)}.${recover}`);
  }).finally(() => { if (awaitingInput === pin) awaitingInput = undefined; });
  if (queuedSharedQuit) {
    queuedSharedQuit = false;
    if (takeQueuedQuit()) hooks.cancelGuarded?.(source);
  }
  return pendingEdit;
}
function finishExcerptCommand(c: EcExcerptCommand, interactive = false) {
  const d = c.draft, b = c.view, source = c.source;
  if (c.failed && c.attempted) return denyExcerpt(b, `The fence command was not applied. ${visitSource(b)}`);
  if (!d || (!d.ops.length && !d.move)) { publishEditEffects(c); return; }
  if (!d.move && !c.sharedHistory && !d.bounds.terminator && !excerptLength(d.body)) {
    discardExcerptDraft(c); d.published?.(); publishEditEffects(c); return;
  }
  const next = parseExcerptDraft(c, d);
  if (next.end !== d.body.end || next.terminator !== d.terminator)
    return denyExcerpt(b, `Edit would change the structural line ending. ${visitSource(b)}`);
  if (d.validate) {
    if (d.ops.reduce((n, [, del, ins]) => n + del.length + ins.length + 32, 0) > LOG_UNITS)
      return denyExcerpt(b, 'Atomic fence edit exceeds the undo budget');
    d.validate();
  } else {
    for (const [pos, del, ins] of d.ops) hooks.checkEdit?.(source, pos, del.length, ins);
    if (!d.move && source.textProperties?.has('read-only'))
      for (const change of textChanges(d.ops)) checkWritableText(source, change.oldStart, change.oldEnd);
  }
  checkedExcerpt(c);
  const move = d.move;
  if (move && (localTree(source).tree !== move.tree || move.tree.current !== move.from))
    return denyExcerpt(b, `The source history changed during this command. ${visitSource(b)}`);
  const len = d.body.rope.length, oldLen = source.rope.length;
  if (!move && len === oldLen && textChanges(d.ops).every(({ start, end, oldStart, oldEnd }) =>
    end - start === oldEnd - oldStart && source.rope.slice(oldStart, oldEnd) === d.body.rope.slice(start, end))) {
    c.draft = undefined;
    d.rollback(); d.published?.(); publishEditEffects(c); return;
  }
  const edge = { view: b.id, command: c.name, materialization: d.materialization, boundaries: d.boundaries };
  if (source.shared) return submitMapped(c, d, interactive, edge, () => publishFenceDraft(c, d, edge));
  c.draft = undefined;
  try { publishFenceDraft(c, d, edge); }
  catch (e) { if (d.validate && source.ver === c.ver) { c.draft = d; discardExcerptDraft(c); } throw e; }
}
function publishFenceDraft(c: EcExcerptCommand, d: EcExcerptDraft, edge: MappedEdge) {
  const { view: b, source } = c, { move } = d;
  c.committing = true;
  try {
    if (move) {
      if (d.replay) for (const step of d.replay) rememberExcerptMarkers(b, step);
      checkoutLocal(source, move.to.id, d);
      return;
    }
    if (c.validation) c.stagedCoordinates = d;
    commitMappedSource(source, d.ops, edge, (entry, i) => {
      if (d.projections?.[i]) excerptProjections.set(entry, d.projections[i]);
      const lost = d.markerMoves?.get(i);
      if (lost) rememberExcerptMarkers(b, { entry, undo: false, lost });
    }, d.published, takeValidation(c));
    publishEditEffects(c);
  } finally { c.stagedCoordinates = undefined; c.committing = false; }
}
// The only publication path for fresh list and fence edits. No callbacks
// between source splices; synchronous after-change edits share the undo edge.
function commitMappedSource(source: EdBuffer, ops: EdAppliedOp[], edge: NonNullable<LocalEdge['excerpt']>,
    record?: (entry: EdLogEntry, i: number) => void, published?: () => void, validation?: LocalTextTransaction) {
  if (validation) {
    const tx = prepareChecked(tx => {
      const s = tx.source(source); s.edge = edge;
      tx.mappedSource = source;
      for (let i = 0; i < ops.length; i++) { const entry = tx.splice(source, ops[i]); record?.(entry, i); }
      tx.afterHooks(true);
    }, validation);
    const s = tx.sources.get(source)!;
    if (s.ops.length === ops.length) s.ops = ops; // Keep exact occurrence authorization, never grant it to hook splices.
    tx.publish();
    if (source.ver === s.before.ver + ops.length) published?.();
    return;
  }
  if (!source.shared) flushPendingUndo(source);
  const before = snap(source), pin = source.pin, oldLen = source.rope.length;
  let pre = oldLen, suf = oldLen;
  source.pin = Math.min(pin, before.ver);
  try {
    for (let i = 0; i < ops.length; i++) {
      const [pos, del, ins] = ops[i];
      source.rope.splice(pos, del.length, ins);
      const entry = logEdit(source as Buffer, pos, del, ins, true);
      record?.(entry, i);
      shiftMarkers(source, pos, del.length, ins.length, entry);
      pre = Math.min(pre, pos); suf = Math.min(suf, source.rope.length - pos - ins.length);
    }
    source.modified = true;
    if (source.folds?.length) { source.folds = []; source._foldVer = (source._foldVer || 0) + 1; }
    publishCheckedSource(source, ops, pre, oldLen - suf, source.rope.length - suf);
    if (!source.shared) recordUndo(source, before, false, edge);
    if (source.ver === before.ver + ops.length) published?.();
  } finally {
    source.pin = pin;
  }
}
// Hook splices follow the mapped batch in the owner's log, in sequential
// source coordinates. Tell the user when that ordinary source hook reached
// beyond what they were editing; the extra edits are part of the undo group.
function reportListHook(c: EcListCommand, version: number, delta: number, available: boolean) {
  const { source, occ, viewRestriction: q } = c;
  if (!available) { message(`${source.name}: a source hook changed the text; this excerpt is unavailable`); return; }
  const i0 = source.log.length - (source.ver - version);
  if (source.log[i0]?.v !== version + 1) {
    message(`${source.name}: a source hook changed the text; visit the source to inspect it`); return;
  }
  const offset = occ.start - occ.base;
  const lo = Math.max(occ.lo, q ? q.s + offset : occ.lo);
  let hi = Math.min(occ.hi + delta, q ? q.e + offset : Infinity);
  for (let i = i0; i < source.log.length; i++) {
    const { pos, del, ins } = source.log[i];
    if (pos < lo || pos + del.length > hi) {
      message(`${source.name}: a source hook edited text outside this list excerpt`); return;
    }
    hi += ins.length - del.length;
  }
}
function finishListCommand(c: EcListCommand, interactive = false) {
  const { view: b, source, occ, draft: d } = c;
  if (c.failed && c.attempted) return denyList(b, 'Excerpt command was not applied');
  if (!d) { publishEditEffects(c); return; }
  checkedList(c);
  const pt = b.pt, mark = b.mark, active = b.markActive, visual = b.visual;
  if (d.validate) d.validate();
  else for (const [p, del, ins] of d.ops) hooks.checkEdit?.(source, p, del.length, ins);
  checkedList(c);
  if (d.ops.length && b.excerptList!.tangle) {
    try { b.excerptList!.tangle.validate(occ, d.rope, d.ops); }
    catch (err) { return denyList(b, errorText(err)); }
  }
  const changes = textChanges(d.ops);
  for (const { oldStart, oldEnd } of changes) checkWritableText(source, oldStart, oldEnd);
  const delta = d.rope.length - source.rope.length;
  if (pt < occ.base || pt > occ.base + occ.end - occ.start + delta || b.pt !== pt)
    return denyList(b, 'Edit would leave the active occurrence');
  if (!d.move && !delta && changes.every(({ start, end, oldStart, oldEnd }) =>
    end - start === oldEnd - oldStart && source.rope.slice(oldStart, oldEnd) === d.rope.slice(start, end))) {
    discardListDraft(c, true);
    b.pt = pt; b.mark = mark; b.markActive = active; b.visual = visual;
    d.published?.();
    publishEditEffects(c);
    return;
  }
  const edge = { view: b.id, occurrence: occ.id, command: c.name };
  const install = () => {
    // Restore pre-batch display coordinates (except explicit marker bindings)
    // before notifying all occurrences, including duplicates in this list.
    c.draft = undefined;
    d.rollback(d.markerBindings);
    publishListDraft(c, d, edge, delta, pt, mark, active, visual);
  };
  if (source.shared) return submitMapped(c, d, interactive, edge, install);
  install();
}
function publishListDraft(c: EcListCommand, d: EcListDraft, edge: MappedEdge, delta: number, pt: number,
    mark: number | null, active: boolean, visual: EdBuffer['visual']) {
  const { view: b, source, occ } = c;
  c.committing = true;
  if (d.markerBindings) c.markerProjection = { bindings: d.markerBindings, end: occ.base + d.rope.local.length };
  try {
    if (d.move) checkoutListHistory(c, d);
    else {
      globalThis.EdExcerptLists.authorize(d.ops, occ.id);
      commitMappedSource(source, d.ops, edge, undefined, undefined, takeValidation(c));
      publishEditEffects(c);
    }
    const next = b.excerptList!.occurrence(occ.id);
    if (!d.move && source.ver !== c.ver + d.ops.length) reportListHook(c, c.ver + d.ops.length, delta, !!next);
    if (next && source.ver === c.ver + d.ops.length && c.window === selWin() && E.current === b) {
      c.window!.pt = b.pt = next.base + pt - occ.base;
      if (mark === null || mark >= occ.base && mark <= occ.base + occ.end - occ.start + delta)
        b.mark = mark === null ? null : next.base + mark - occ.base;
      b.markActive = active; b.visual = visual;
      rememberListOccurrence(b, occ.id);
      c.publishedVer = source.ver;
      d.published?.();
    }
  } finally {
    if (c.markerProjection) {
      c.markerProjection = undefined;
      restoreDraftMarkers(b, d.markerBindings!);
      d.rollback();
    }
    c.committing = false;
  }
}
function publishCheckedSource(b: EdBuffer, ops: EdAppliedOp[], pre: number, oldEnd: number, newEnd: number) {
  try {
    hooks.edited?.(b, ops.length === 1 ? b.log.at(-1) ?? null : null, { ops, ver: b.ver });
    publishEdits(b, ops, E.editOrigin);
  }
  catch (e) { reportError(e); }
  if (!inChangeHook && !E.inhibitModHooks) try { runChangeHook(b, 'after-change-functions', [pre + 1, newEnd + 1, oldEnd - pre]); }
  catch (e) { reportError(e); }
}
function markSaved(b: EdBuffer, clearModified = true) {
  if (b.excerpt || b.excerptList) return;
  if (clearModified) b.modified = false;
  const h = (b as Buffer)._history ??= emptyHistory(b.ver, b.ver);
  h.savedVer = b.ver;
  if (h.ver === b.ver && h.tree) h.saved = h.tree.current.id;
}
/* Capture the submitted undo revision, not the revision displayed when I/O completes. */
function captureSaveRevision(b: EdBuffer) {
  flushPendingUndo(b);
  finishSideEdit(b);
  const ver = b.ver, h = (b as Buffer)._history;
  const node = h?.ver === ver ? h.tree?.current : undefined;
  const id = node?.id, coalescedVersion = node?.data.coalescedVersion;
  if (node) h!.typeRun = SELF_INSERT_LIMIT;
  return (clearModified: boolean) => {
    if (b.ver === ver) return markSaved(b, clearModified);
    const now = (b as Buffer)._history;
    const submitted = id === undefined ? undefined : now?.tree?.find(id);
    if (now && submitted && submitted.data.coalescedVersion === coalescedVersion) {
      now.saved = submitted.id; now.savedVer = ver;
      b.modified = !atSavedRevision(b);
    } else {
      invalidateSaved(b);
      b.modified = true;
    }
  };
}
// Unlike the user-settable modified flag, these identities only match the accepted save point.
function atSavedRevision(b: EdBuffer) {
  const h = (b as Buffer)._history, node = h?.tree?.current;
  return !!h && (h.savedVer === b.ver || h.ver === b.ver && !!node && (node.id === h.saved || node.data.initialVersion === h.savedVer));
}
/* The saved revision moved on disk while the buffer stayed dirty. No existing undo node is its save point. */
function invalidateSaved(b: EdBuffer) {
  const h = (b as Buffer)._history;
  if (h) { h.saved = -1; h.savedVer = -1; }
}
function undoStep(b: EdBuffer, macros?: boolean) {
  checkedTransaction?.refuse('Cannot undo inside a checked change hook');
  if (b.excerptList) return withListCommand(b, c => stageListHistory(c, true));
  if (b.excerpt) return withExcerptCommand(b, c => stageExcerptHistory(c, true));
  /* A replica retains groups while OT transforms each move through everyone else's edits. */
  if (b.shared && hooks.undoShared) { movedHistory(); return hooks.undoShared(b, macros); }
  const node = localTree(b).tree.current.parent;
  if (!node) return signal('user-error', atOldest(b));
  return checkoutLocal(b, node.id);
}
function redoStep(b: EdBuffer, branch?: number, macros?: boolean) {
  checkedTransaction?.refuse('Cannot redo inside a checked change hook');
  if (b.excerptList) return withListCommand(b, c => stageListHistory(c, false, branch));
  if (b.excerpt) return withExcerptCommand(b, c => stageExcerptHistory(c, false, branch));
  if (b.shared && hooks.redoShared) { movedHistory(); return hooks.redoShared(b, branch, macros); }
  const current = localTree(b).tree.current;
  const node = branch === undefined ? current.preferred : current.children[branch - 1];
  if (!node) return signal('user-error', branch === undefined ? 'Already at newest change' : 'No such redo branch');
  return checkoutLocal(b, node.id);
}
function finishUndo(b: EdBuffer, before: EdSnap, failed = false, typing = true) {
  if (b.excerpt || b.excerptList || E.suppressUndo || b.shared) return;
  if ((failed || before.checkedWorkspace) && b.ver === before.ver) return;
  if (E.noUndo) { b.pendingUndo = null; return; }
  if (b.ver === before.ver && !b.pendingUndo) return;
  if (hooks.inSession && hooks.inSession(b)) { if (!b.pendingUndo && unrecorded(b, before).ver < b.ver) b.pendingUndo = before; return; }
  const base = b.pendingUndo || before, inSession = b.pendingUndo !== null;
  b.pendingUndo = null;
  const from = unrecorded(b, base);
  if (changedSince(b, from.ver)) {
    const self = intern('self-insert-command');
    recordUndo(b, base, typing && !base.cursors && !inSession && E.thisCommand === self && E.lastCommand === self);
  } else advanceNeutralHistory(b, from);
}
function finishInsertionUndo(b: EdBuffer) {
  const { noUndo } = E;
  E.noUndo = false; // that is about the command, which ran in another buffer
  try { if (b.pendingUndo) finishUndo(b, b.pendingUndo); } finally { E.noUndo = noUndo; }
}
globalThis.EdHistory = {
  nodes: b => (b.shared && globalThis.EdSharedHistory ? globalThis.EdSharedHistory.nodes(b) : localTree(b).tree.nodes()),
  entries(b) {
    if (b.shared && globalThis.EdSharedHistory) return globalThis.EdSharedHistory.entries(b);
    const { h, tree } = localTree(b);
    return tree.entries(() => !b.shared && (b as Buffer)._history === h);
  },
  current: b => (b.shared && globalThis.EdSharedHistory ? globalThis.EdSharedHistory.current(b) : localTree(b).tree.current.id),
  text: async (b, id) => {
    if (b.shared && globalThis.EdSharedHistory) return globalThis.EdSharedHistory.text(b, id);
    const { tree } = localTree(b), { ops } = localPath(tree, tree.get(id));
    return replayHistory(b.text, ops.map(({ entry: e, undo }) => undo ? [e.pos, e.ins.length, e.del] : [e.pos, e.del.length, e.ins]));
  },
  checkout: (b, id, abort, macro) => (b.shared && globalThis.EdSharedHistory ? globalThis.EdSharedHistory.checkout(b, id, abort) : checkoutLocal(b, id, undefined, abort, macro)),
  macro(b, undo) {
    if (b.shared && globalThis.EdSharedHistory) return globalThis.EdSharedHistory.macro(b, undo);
    const { tree } = localTree(b), macro = tree.macro(undo);
    if (!macro) return null;
    const { up, down } = tree.path(macro.to);
    return up.some(n => n.data.link) || down.some(n => n.data.link) ? null : macro; // a linked edit is undone alone
  },
};

/* ---------- the command loop ---------- */
// Named invocation (M-x, menus) has no key sequence. A binding introduced by
// this language is still its command, even when supplied by user init.
function namedFenceCommand(t: Pick<InlineTarget, 'source' | 'view' | 'list'>, def: SchemeValue) {
  const cmd = L.cmdSym(def);
  if (t.list) {
    const local = listLanguageMaps(t as InlineTarget, activeMaps(t.source)).local;
    return listProjectsCommand(t as InlineTarget, def, whereIs(def, local).length > 0);
  }
  if (fencePolicy('fence-container-commands', cmd)) return false;
  if (fencePolicy('fence-editing-commands', cmd)) return true;
  const container = activeMaps(t.source);
  return whereIs(def, activeMaps(t.view).filter(map => !container.includes(map))).length > 0;
}
function runInlineCommand(def: SchemeValue) {
  const target = inlineTarget(E.current);
  if (!target || !namedFenceCommand(target, def)) return null;
  return target.list ? runListLanguage(target, () => callInteractivelySafe(def)) : runInline(target, def);
}
function checkKeyCommand(b: EdBuffer, guard: () => void) {
  if (E.current !== b) signal('user-error', 'Command cancelled: its original buffer changed');
  guard();
}
function runSelectedCommand(def: SchemeValue) {
  const projected = runInlineCommand(def);
  if (projected) return projected;
  const b = E.current, guard = hooks.beforeKeyCommand?.(def, b, hooks.captureCommandInput?.(b));
  const invoke = () => {
    if (guard) checkKeyCommand(b, guard);
    return callInteractively(def);
  };
  return globalThis.EdCursors?.run(def, b, invoke) ?? invoke();
}
function bindInputCommand(def: SchemeValue, b: EdBuffer, event?: EdQueuedKey): BoundDebuggerCommand | undefined {
  const bound = hooks.bindDebuggerCommand?.(def, b, event);
  if (bound) return bound;
  if (event?.real && (def === intern('kill-buffer') || def === intern('kill-current-buffer'))) {
    const close = hooks.bindDebuggerClose?.(b, event.commandOrigin);
    if (close) return () => callInteractivelySafe(def, undefined, undefined, close);
  }
}
function runCommand(def: SchemeValue, keys?: string, clipboard?: EdQueuedClipboardCommand, target = inlineTarget(E.current),
    projected?: boolean, discard?: EdKeyboardDiscard, event?: EdQueuedKey, fresh?: EdFreshKey): Promise<void> {
  if (inBufferEditPlan()) return replayKeysCommand(def, keys);
  const b = E.current, origin = event?.commandOrigin;
  const bound = bindInputCommand(def, b, event);
  const guard = hooks.beforeKeyCommand?.(def, b, event ? origin : hooks.captureCommandInput?.(b)) || undefined;
  if (bound) return executeCommand(def, keys, clipboard, undefined, discard, guard, bound);
  if (target?.list && (projected ?? namedFenceCommand(target, def)))
    return executeCommand(def, keys, clipboard, invoke => runListLanguage(target, invoke), undefined, guard);
  if (target?.list) return executeCommand(def, keys, clipboard, undefined, discard, guard);
  if (target && (projected ?? namedFenceCommand(target, def)))
    return runInline(target, def, keys, clipboard, guard);
  // Only a host reader's command-name selection may use the M-x ingress target.
  const bindSelected = origin && def === intern('execute-extended-command')
    ? (selected: SchemeValue, confirmed: boolean) => bindInputCommand(selected, b, confirmed ? event : undefined) : undefined;
  return executeCommand(def, keys, clipboard, undefined, discard, guard, undefined, bindSelected, fresh);
}
async function runListLanguage(t: InlineTarget, invoke: () => Promise<SchemeValue>) {
  const { source: display, view, window } = t, language = t.list!, { item, raw } = language;
  checkInlineTarget(t);
  if (inlineRunning || (globalThis.EdCursors?.count(window) ?? 1) > 1)
    return denyList(display, 'Excerpt language editing requires one active caret');
  const access = raw ? { s: 0, e: item.hi - item.lo } : listFenceAccess(view, item);
  const from = (p: number) => {
    const at = p + item.start - item.base;
    if (at < item.lo || at > item.hi) return null;
    const logical = raw ? at - item.lo : excerptPoint(view, at);
    return logical !== null && access && logical >= access.s && logical <= access.e ? logical : null;
  };
  const point = from(display.pt), mark = display.mark === null ? null : from(display.mark);
  if (!access || point === null || (display.markActive || display.visual) && mark === null)
    return denyList(display, 'Point or selection crosses the language range');
  const saved = view.restriction, c = raw ? undefined : openExcerptCommand(view);
  if (raw) {
    raw.range = { rope: item.source.rope, start: item.lo, end: item.hi };
    view.locals = item.source.locals ? new Map(item.source.locals) : null;
    view.readOnly = item.source.readOnly || display.readOnly;
  }
  view.restriction = access;
  view.pt = point; view.mark = mark; view.markActive = display.markActive; view.visual = display.visual;
  view.evilState = display.evilState;
  inlineRunning = t; E.current = view;
  try {
    const result = await invoke();
    checkInlineTarget(t);
    if (E.current !== view) return denyList(display, 'Language command left its editing context');
    if (c?.failed) return denyList(display, 'Language edits were not applied');
    const offset = item.base - item.start;
    const plan = c ? listFencePlan(display, item, c) : {
      ops: language.draft?.ops.map(([p, del, ins]): EdEditOp => [p + offset, del, ins]) ?? [],
      point: (p: number) => p >= 0 && p <= view.rope.length ? p + item.lo + offset :
        denyList(display, 'Point would leave the accessible excerpt range'),
    };
    const newPoint = plan.point(view.pt);
    const newMark = view.mark !== null ? plan.point(view.mark) : null;
    if (!raw && (view.pt < (view.restriction?.s ?? 0) || view.pt > (view.restriction?.e ?? view.rope.length)))
      return denyList(display, 'Point would leave the accessible language range');
    E.current = display;
    if (plan.ops.length) applyOps(display, plan.ops);
    window.pt = display.pt = newPoint;
    if (newMark !== null || mark !== null) display.mark = newMark;
    display.markActive = view.markActive; display.visual = view.visual; display.evilState = view.evilState;
    rememberListOccurrence(display, item.id);
    const published = c?.draft?.published ?? language.draft?.published;
    if (published) afterTextPublication(display, published);
    return result;
  } finally {
    if (c) { discardExcerptDraft(c); excerptCommands.delete(view); }
    if (raw) {
      raw.range = null;
      view.locals = null;
      if (language.draft) {
        view.ver++;
        clearEditLog(view);
        invalidateExcerptSyntax(view);
      }
    }
    view.restriction = saved;
    inlineRunning = null;
    if (E.current === view) E.current = E.mini ? E.minibuf : E.win!;
  }
}
async function replayKeysCommand(def: SchemeValue, keys?: string) {
  const d = editReplay!;
  d.pin.validate();
  const ch = keys ? keyChar(keys) : null;
  L.set('last-command-event', ch ? L.mkchar(ch) : keys ? intern(keys) : false);
  E.thisCommand = L.cmdSym(def); E.thisKeys = keys || ''; E.keepPrefix = false;
  hooks.replayCommand?.(def, d.draft, 'before');
  try { await callInteractivelySafe(def); }
  catch (e) {
    E.prefixArg = null; E.uArg = false; E.uDigits = null;
    hooks.replayCommand?.(def, d.draft, 'failed');
    throw e;
  }
  d.pin.validate();
  E.lastCommand = E.thisCommand;
  if (!E.keepPrefix) { E.prefixArg = null; E.uArg = false; E.uDigits = null; }
  hooks.replayCommand?.(def, d.draft, 'after');
}
async function runInline(t: InlineTarget, def: SchemeValue, keys?: string, clipboard?: EdQueuedClipboardCommand, guard?: () => void) {
  const { source, view, window } = t;
  checkInlineTarget(t);
  if (inlineRunning || (globalThis.EdCursors?.count(window) ?? 1) > 1)
    return signal('user-error', 'Fence editing requires one active caret');
  const at = Ed.excerptPoint(view, source.pt), mark = source.mark === null ? null : Ed.excerptPoint(view, source.mark);
  if (at === null || (source.markActive || source.visual) && mark === null)
    return signal('user-error', 'Point or selection crosses the logical fence body');
  // Keep the displayed corners, not their unequal logical columns or post-edit positions.
  const selection = source.visual ? { type: source.visual, mark: source.mark ?? source.pt, pt: source.pt } : undefined;
  const wasInserting = source.evilState === 'insert' || source.evilState === 'replace';
  view.pt = at; view.mark = mark; view.markActive = source.markActive; view.visual = source.visual;
  view.evilState = source.evilState;
  inlineRunning = t; E.current = view;
  let projected = false;
  try {
    await executeCommand(def, keys, clipboard, undefined, undefined, guard);
    if (t.failed || E.current !== view || !inlineStillHere(t)) return;
    const p = Ed.excerptSourcePoint(view, view.pt);
    if (p === null) return;
    window.pt = source.pt = p;
    if (view.mark !== null) source.mark = Ed.excerptSourcePoint(view, view.mark);
    else if (mark !== null) source.mark = null;
    source.markActive = view.markActive; source.visual = view.visual;
    if (wasInserting && view.evilState !== 'insert' && view.evilState !== 'replace' && view.marks['^'] !== undefined) {
      const exit = excerptSourcePoint(view, view.marks['^']);
      if (exit !== null) source.marks['^'] = exit;
    }
    source.evilState = view.evilState;
    projected = true;
  } finally {
    inlineRunning = null;
    if (E.current === view) E.current = E.mini ? E.minibuf : E.win!;
    hooks.finishFenceModal?.(view, source, projected, selection);
  }
}
async function executeCommand(def: SchemeValue, keys?: string, clipboard?: EdQueuedClipboardCommand,
    around?: (invoke: () => Promise<SchemeValue>) => Promise<SchemeValue>, discard?: EdKeyboardDiscard, guard?: () => void,
    bound?: BoundDebuggerCommand, bindSelected?: BindSelectedCommand, fresh?: EdFreshKey) {
  const b = E.current, outerExcerpt = excerptCommands.get(b);
  if (outerExcerpt && !E.depth) return reportError(new SchemeError('user-error', 'A fence command is already running', []));
  const ch = keys ? keyChar(keys) : null;
  L.set('last-command-event', ch ? L.mkchar(ch) : (keys ? intern(keys) : false));
  E.thisCommand = L.cmdSym(def);
  E.thisKeys = keys || '';
  if (!E.suppressUndo) commandStep = nextStep();
  if (!E.mini && E.depth === 0) { E.echo = ''; E.startError = null; }
  E.miniFlash = '';
  if (!E.running) finishSideEdits();
  else if (!E.suppressUndo) finishSideEdit(b); // of a command that waits, for an answer say
  const before = snap(b), wasActive = b.markActive, pin = b.pin;
  const excerpt = b.excerpt ? outerExcerpt ?? openExcerptCommand(b, E.thisCommand) : undefined;
  const outerList = listCommands.get(b);
  if (outerList && !E.depth) return reportError(new SchemeError('user-error', 'An excerpt command is already running', []));
  const list = b.excerptList ? outerList ?? openListCommand(b, E.thisCommand) : undefined;
  before.cursors = globalThis.EdCursors?.snapshot(b);
  const priorCapture = cursorUndoScope.get(b);
  // In a text beside the one of :normal the change is a side edit.
  if (!b.shared && (priorCapture || !E.suppressUndo)) cursorUndoScope.set(b, before);
  if (before.ver < b.pin) b.pin = before.ver;
  E.keepPrefix = false; E.keepMark = false; E.noUndo = false;
  if (E.depth === 0) L.S.resetStack();
  let layout = windowLayout(), failed = false;
  let notice = layoutNotices.get(FS());
  let restoreRowGoal: (() => void) | undefined;
  let editedExcerptRevision: number | undefined;
  const outerRecipe = replayRecipe;
  replayRecipe ??= captureRecipeInput();
  const commandGeneration = selectionGeneration;
  const singleSave = b.excerptList && E.thisCommand === intern('save-source-at-point');
  const saveOrigin = singleSave && listLease(b, false);
  const endWriteCommand = hooks.beginWorkspaceCommand?.();
  const lifecycle = globalThis.Ed.beginLifecycleCommand?.(def, false, false, guard);
  E.running++;
  try {
    restoreRowGoal = hooks.resetRowGoal?.(def, b);
    if (hooks.preCommand) hooks.preCommand(def, b);
    try { L.resetOps(); L.runHook('pre-command-hook'); }
    catch (e) { if (excerpt) excerpt.failed = true; if (list) list.failed = true; reportError(e); }
    lifecycle?.check();
    if (saveOrigin && !saveOrigin()) signal('user-error', 'The save occurrence changed before the command began');
    if (commandGeneration !== selectionGeneration || b !== E.current) checkOutputOrigin(def);
    layout = windowLayout();
    notice = layoutNotices.get(FS());
    const cursors = globalThis.EdCursors;
    if (clipboard && !clipboard.valid()) quietQuit();
    const invoke = async () => {
      if (!clipboard) {
        const c = list ?? excerpt;
        const plainBurst = c?.guard && keys && /^[\p{L}\p{N}]$/u.test(keys) && def === intern('self-insert-command') &&
          !typedHandler(keys);
        if (guard) checkKeyCommand(b, guard);
        if (discard && keys === 'Z Q') return discard();
        let running: Promise<SchemeValue>;
        commandKey = fresh;
        try { running = bound ? bound() as Promise<SchemeValue> : callInteractivelySafe(def, discard, bindSelected); }
        finally { commandKey = undefined; }
        const result = await running;
        // Drain a waiting burst of unbound word characters, not a macro, prefix,
        // menu, electric pair or custom key. Run the actual language self-insert
        // for each; the checked writer still decides the bounds of the whole batch.
        if (plainBurst && c?.guard &&
            E.lastKeyReal && !E.depth && !E.prefixArg && (cursors?.count(c.window!) ?? 1) === 1) {
          for (let i = 1; i < SELF_INSERT_LIMIT && c.guard() && !c.failed; i++) {
            const it = queue[0], w = selWin(), reader = E.current;
            if (!it?.real || !/^[\p{L}\p{N}]$/u.test(it.k) || typedHandler(it.k) || !w || w !== c.window || selectionGeneration !== c.generation ||
                it.frame !== undefined && it.frame !== E.frame ||
                it.resumed !== undefined && it.resumed !== selectionGeneration ||
                (queuedPins.has(it) && !validSharedInput(queuedPins.get(it)!)) ||
                it.tangleInput && !it.tangleInput() ||
                lookupWith(activeMaps(w.buffer), it.k) !== undefined || lookupWith(activeMaps(E.current), it.k) !== undefined ||
                hooks.canSelfInsert && !hooks.canSelfInsert(E.current)) break;
            queue.shift();
            if (!it.noRecord) hooks.recordKey?.(it);
            if (await hooks.beforeKey?.(it.k)) break;
            if (E.current !== reader || w !== selWin() || c.generation !== selectionGeneration || !c.guard())
              return signal('user-error', `Shared insert burst cancelled: its source or window changed.${keepSharedInput(it.k)}`);
            L.set('last-command-event', L.mkchar(it.k)); E.thisKeys = it.k;
            await callInteractivelySafe(def);
          }
        }
        return result;
      }
      L.resetOps(); await clipboard.run();
      return false;
    };
    const run = around ? () => around(invoke) : invoke;
    if (cursors && !bound) await cursors.run(def, b, run); else await run();
    if (list && !outerList) {
      const request = finishListCommand(list, true);
      if (request) await request;
      if (!list.failed && !list.attempted && list.pt !== b.pt && list.viewVer === b.ver && list.window === selWin() &&
          b === E.current && b.pt >= list.occ.base && b.pt <= list.occ.base + list.occ.end - list.occ.start)
        rememberListOccurrence(b, list.occ.id);
    }
    if (inlineRunning?.view === b) checkInlineTarget(inlineRunning);
    if (excerpt && !outerExcerpt) {
      const revision = excerpt.source.ver;
      const request = finishExcerptCommand(excerpt, true);
      if (request) await request;
      if (!excerpt.failed && inlineRunning?.view === b) {
        inlineRunning.ver = excerpt.source.ver; inlineRunning.point = excerpt.source.pt;
      }
      else if (!excerpt.failed && excerpt.source.ver !== revision) editedExcerptRevision = excerpt.source.ver;
    }
  }
  catch (e) { if (excerpt) excerpt.failed = true; failed = true; reportError(e); if (!keepsReplay(e)) flushReplay(); }
  finally {
    if (list && !outerList) { list.sealed = true; discardListDraft(list); }
    if (excerpt && !outerExcerpt) {
      excerpt.sealed = true;
      discardExcerptDraft(excerpt);
    }
    if (inlineRunning?.view === b && !outerExcerpt) inlineRunning.failed = failed || excerpt?.failed;
    if (failed || list?.failed || excerpt?.failed) restoreRowGoal?.();
    E.running--;
    if (cursorUndoScope.get(b) === before) {
      if (priorCapture) cursorUndoScope.set(b, priorCapture); else cursorUndoScope.delete(b);
    }
    if (b.shared) hooks.finishCursorUndo?.(b, before);
    finishUndo(b, before, failed);
    b.pin = pin;
    if (!E.running) finishSideEdits();
    if (!E.keepMark && wasActive && !b.visual && changedSince(b, before.ver)) b.markActive = false;
    E.lastCommand = E.thisCommand;
    if (!E.keepPrefix) { E.prefixArg = null; E.uArg = false; E.uDigits = null; }
    try { if (hooks.postCommand) hooks.postCommand(def, b, failed); } catch (e) { reportError(e); }
    if (E.win?.restriction) E.win.pt = clampPoint(E.win, E.win.pt);
    try { L.resetOps(); L.runHook('post-command-hook'); } catch (e) { reportError(e); }
    const now = windowLayout(), published = layoutNotices.get(FS());
    if (!failed && now !== layout) Ed.layouts?.changed();
    if (now !== layout && (notice === published || now !== published?.layout))
      try { L.resetOps(); L.runHook('window-configuration-change-hook'); } catch (e) { reportError(e); }
    if (excerpt && excerpt.source.ver === editedExcerptRevision && excerpt.generation === selectionGeneration && E.current === b)
      hooks.finishFenceModal?.(b, b, true);
    if (list?.publishedVer !== undefined && list.source.ver === list.publishedVer && list.generation === selectionGeneration && E.current === b)
      hooks.finishFenceModal?.(b, b, true);
    if (excerpt && !outerExcerpt) excerptCommands.delete(b);
    if (list && !outerList) listCommands.delete(b);
    replayRecipe = outerRecipe;
    endWriteCommand?.();
    lifecycle?.end?.();
    if (!E.running) nextStep();
    if (!E.running && deferredCommands.length) wakeUp(); // also covers a host invoking runCommand directly
  }
}
// Explicit publications also notify direct Scheme callers. Dispatch still detects subsequent
// ordinary window operations, but must not notify a second time for the very same swap.
const layoutNotices = new WeakMap<EdFrameState, { layout: string }>();
function notifyLayoutChange() {
  Ed.layouts?.changed();
  if (E.running) layoutNotices.set(FS(), { layout: windowLayout() });
  try { L.runHook('window-configuration-change-hook'); } catch (e) { reportError(e); }
}
/* The window tree and what each window shows, as a string: a command that changes it runs
   window-configuration-change-hook. */
function windowLayout() {
  if (!E.root) return '';
  const walk = (n: EdWindow | Split): string => (n instanceof Split ? n.dir + (n.sizes ?? '') + '(' + n.children.map(walk).join(',') + ')' : n.id + ':' + (n.buffer ? n.buffer.id : 0));
  return walk(E.root);
}
/* Run FN as a callback outside any command (a thread result): its edits become one undo step,
   the log is pinned while it runs, errors go to the echo area, and the screen is redrawn. */
function runCallback<T>(fn: () => T) {
  const b = E.current, before = snap(b), pin = b.pin;
  const scoped = !b.shared && !cursorUndoScope.has(b);
  if (scoped) cursorUndoScope.set(b, before);
  let failed = false;
  if (before.ver < b.pin) b.pin = before.ver;
  E.noUndo = false;
  if (!E.running) nextStep();
  const wasOutside = excerptCallbackOutsideCommand;
  const excerpt = b.excerpt && !E.running && !excerptCommands.has(b) ? openExcerptCommand(b) : undefined;
  const list = b.excerptList && !E.running && !listCommands.has(b) ? openListCommand(b) : undefined;
  excerptCallbackOutsideCommand = wasOutside || !!E.running;
  try {
    L.resetOps();
    const result = fn();
    if (list) {
      if (result && typeof result === 'object' && 'then' in result) denyList(b, 'An asynchronous callback cannot write to an excerpt list');
      finishListCommand(list);
    }
    if (excerpt) {
      if (typeof result === 'object' && result !== null && 'then' in result && typeof result.then === 'function')
        denyExcerpt(b, 'An asynchronous callback cannot write to a fence view');
      finishExcerptCommand(excerpt);
    }
    return result;
  }
  catch (e) { failed = true; reportError(e); return undefined; }
  finally {
    excerptCallbackOutsideCommand = wasOutside;
    if (list) { discardListDraft(list); listCommands.delete(b); }
    if (excerpt) { discardExcerptDraft(excerpt); excerptCommands.delete(b); }
    if (scoped) cursorUndoScope.delete(b);
    finishUndo(b, before, failed, false); b.pin = pin;
    if (b.ver !== before.ver) endTypeRun(b);
    if (!E.running) { finishSideEdits(); nextStep(); }
    render();
  }
}

/* A timer has no command or Insert session to inherit. Capture undo only in the buffers it
   actually edits, including a buffer it selects with with-current-buffer. */
let timerActive = false;
function runTimer(fn: () => void) {
  const { noUndo, cmdSeq } = E;
  nextStep(); timerActive = true; E.noUndo = false;
  try { L.resetOps(); fn(); return true; }
  catch (e) { reportError(e); return false; }
  finally {
    finishSideEdits();
    timerActive = false; E.noUndo = noUndo; E.cmdSeq = cmdSeq;
    render();
  }
}
// Typeahead may legitimately move to another window (for example C-x o).
// A queued file write, unlike that motion, must not acquire its new target.
const outputCommands = new Set<SchemeValue>(['save-buffer', 'save-source-at-point', 'write-file', 'babel-tangle'].map(k => intern(k)));
function checkOutputOrigin(def: SchemeValue) {
  if (outputCommands.has(L.cmdSym(def))) signal('user-error', 'File command cancelled: its source or window changed');
}
async function dispatch(k: string | EdQueuedClipboardCommand, prompt?: Pick<KeyReadOpts, 'mini' | 'cancel' | 'input'>, event?: EdQueuedKey) {
  const frame = event?.frame, recipe = event?.tangleInput;
  if (frame !== undefined && E.frame !== frame) return message('Typeahead cancelled: its frame changed');
  if (event?.resumed !== undefined && event.resumed !== selectionGeneration) return;
  if (recipe && !recipe()) return message('Tangle key cancelled: its preview changed');
  const cancelledModal = !E.mini && hooks.cancelStaleFenceModal?.();
  // Named dispatch is a fresh command, not another keystroke for the cancelled session.
  if (cancelledModal && (typeof k !== 'string' || !k.startsWith('<cmd:'))) return;
  if (typeof k !== 'string') {
    if (k.valid()) await runCommand(intern(k.name), '', k);
    return;
  }
  if (k.startsWith('<cmd:')) {
    const def = intern(k.slice(5, -1));
    if (event?.generation !== undefined && event.generation !== selectionGeneration) checkOutputOrigin(def);
    if (event?.pasteText !== undefined) E.pasteText = event.pasteText;
    await runCommand(def, '', undefined, undefined, undefined, undefined, event); return;
  }
  if (!inBufferEditPlan() && E.frame && globalThis.EdWidgets) {
    const widgetKey = EdWidgets.key(E.frame, k);
    if (widgetKey && await widgetKey) return;
  }
  if (hooks.beforeKey && await hooks.beforeKey(k)) return;
  if (frame !== undefined && E.frame !== frame) return message('Typeahead cancelled: its frame changed');
  if (event?.resumed !== undefined && event.resumed !== selectionGeneration) return;
  if (recipe && !recipe()) return message('Tangle key cancelled: its preview changed');
  if (E.uArg && /^(-|[0-9])$/.test(k)) {
    E.uDigits = (E.uDigits || '') + k;
    E.prefixArg = k === '-' && E.uDigits === '-' ? intern('-') : Number(E.uDigits);
    E.echo = 'C-u ' + E.uDigits + '-'; return;
  }
  const owner = E.current, target = inlineTarget(owner);
  let continuation: KeyReadOpts | undefined = prompt, lastEvent = event;
  const fromDevice = (key?: EdQueuedKey) => !!key?.keyboard && !key.typeahead && key.resumed === undefined &&
    key.frame === E.frame && key.generation === selectionGeneration;
  let deviceSequence = fromDevice(event);
  const discard = !E.depth && event && discardKeys.get(event);
  let seq = k;
  try {
    for (;;) {
      if (recipe && !recipe()) return message('Tangle key cancelled: its preview changed');
      const ownerMaps = activeMaps(owner), ownerDef = lookupWith(ownerMaps, seq);
      const binding = target ? fenceBinding(target, seq, ownerMaps, ownerDef) : null;
      const def = binding ? binding.def : ownerDef;
      if (def === undefined && seq === 'ESC') {
        E.pendingKeys = 'ESC'; if (!E.mini) E.echo = 'ESC-';
        if (!continuation && !target && !owner.excerpt) continuation = { as: LOOP_READER, input: captureInputTarget(null) };
        continuation ??= { as: LOOP_READER };
        const k2 = await nextKey(continuation);
        deviceSequence &&= fromDevice(continuation.event);
        requireInputTarget(continuation?.input, continuation?.mini);
        seq = normKey(k2.startsWith('M-') ? k2 : 'M-' + k2);
        continue;
      }
      if (def === PREFIX) {
        E.pendingKeys = seq;
        if (!E.mini && /^[CM]-|^ESC/.test(seq)) E.echo = seq + '-';
        if (!continuation && !target && !owner.excerpt) continuation = { as: LOOP_READER, input: captureInputTarget(null) };
        continuation ??= { as: LOOP_READER };
        const k2 = await nextKey(continuation);
        lastEvent = continuation?.event;
        deviceSequence &&= fromDevice(lastEvent);
        requireInputTarget(continuation?.input, continuation?.mini);
        if (k2 === 'ESC' || k2 === 'C-g') {
          if (!E.mini && k2 === 'C-g') globalThis.EdCursors?.cancel();
          E.pendingKeys = ''; E.echo = k2 === 'C-g' ? 'Quit' : '';
          E.prefixArg = null; if (hooks.undefinedKey) hooks.undefinedKey(seq, true);
          return;
        }
        seq = seq + ' ' + k2;
        continue;
      }
      E.pendingKeys = '';
      if (def === undefined) {
        if (seq === k && selfInsertable(k) && (!hooks.canSelfInsert || hooks.canSelfInsert(E.current))) {
          await runCommand(intern('self-insert-command'), k, undefined, target, undefined, undefined, event); return;
        }
        if (inBufferEditPlan()) return refuse(`${seq} is undefined in checked replay`);
        message(seq + ' is undefined'); ding();
        E.prefixArg = null; if (hooks.undefinedKey) hooks.undefinedKey(seq);
        return;
      }
      if (event?.generation !== undefined && event.generation !== selectionGeneration) checkOutputOrigin(def);
      const approve = discard && (seq === ':' && def === intern('evil-ex') ||
        seq === 'Z Q' && def === intern('evil-quit-without-saving') && lastEvent?.keyboard &&
        lastEvent.generation === event?.generation && lastEvent.resumed === undefined);
      // Like Z Q: every key of the sequence came from the device in this generation, none replayed or resumed.
      const fresh = !E.depth && deviceSequence && fromDevice(event) ? freshKey(def) : undefined;
      await runCommand(def, seq, undefined, target, binding?.projected, approve ? discard : undefined, event, fresh);
      return;
    }
  } finally {
    if (E.pendingKeys && continuation?.input && !continuation.input(continuation.mini)) {
      E.prefixArg = null; E.uArg = false; E.uDigits = null;
    }
    E.pendingKeys = '';
  }
}
async function commandLoop() {
  const opts: KeyReadOpts & { commands: true } = { sentinel: true, topLevel: true, commands: true };
  for (;;) {
    try {
      // A scope left by the command before may have made a buffer current that a change hook had killed meanwhile.
      const shown = selWin()?.buffer;
      if (shown && !E.mini && !E.current.minibuf && !bufferLive(E.current)) E.current = shown;
      const k = await nextKey(opts);
      if (k === DEFERRED_COMMAND) {
        E.running++;
        try { await deferredCommands.shift()!(); } finally { E.running--; if (!E.running) { finishSideEdits(); nextStep(); } }
      } else if (k !== SENTINEL) {
        dispatchingParkedInput = opts.event?.resumed === undefined ? undefined : opts.event;
        try { await dispatch(k, undefined, opts.event); } finally { dispatchingParkedInput = undefined; }
      }
    }
    catch (e) { reportError(e); flushReplay(); }
  }
}
/* Run KEYS as if typed, in a nested loop, and return when they are used up (for :normal). */
async function executeKeys(keys: string[]) {
  const replay = inBufferEditPlan() ? editReplay : undefined;
  pushSentinel(keys); keyLoops++;
  const opts: KeyReadOpts & { commands: true } = { as: LOOP_READER, sentinel: true, commands: true };
  E.depth++;
  try {
    for (;;) {
      replay?.pin.validate();
      const k = await nextKey(opts);
      if (k === SENTINEL) break;
      try { await dispatch(k, undefined, opts.event); }
      catch (e) {
        const keep = keepsReplay(e);
        if (!replay) reportError(e);
        else if (replay.failed || endReplay || !(L.isQuit(e) ? L.isQuietQuit(e) : foundNothing(e))) throw e;
        else if (!keep && !L.isQuit(e)) { replay.failedLines++; replay.failure ??= errorText(e); }
        if (keep) continue;
        while (queue.length && queue[0].k !== SENTINEL) queue.shift();
      }
    }
  } catch (e) {
    if (replay) {
      while (queue.length && !queue[0].real && queue.shift()!.k !== SENTINEL) { /* discard unused replay */ }
    }
    throw e;
  } finally { E.depth--; keyLoops--; }
}

const searchPaint = new WeakMap<EdWindow, EdSearchPaint>();
const searchPreviewPaint = new WeakMap<EdWindow, EdSearchPaint>();

/* ---------- redisplay ---------- */
/* S as it is drawn. A character that turns the text around it, or breaks its line, would let the screen show another text
   than the buffer holds: it is drawn as a mark in the one cell it counts for. */
const drawn = (s: string) => s.replace(/[\u061c\u2028-\u202e\u2066-\u2069]/g, '\ufffd');
const esc = (s: string) => drawn(s).replace(/[&<>"]/g, c => c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;');
const CLS_NAMES = ['', 'cm', 'st', 'pa', 'nu', 'kw', 'fn', 'co', 'qu', 'dc'];
const FLAG = { REGION: 1, MATCH: 2, LAZY: 4, PAREN: 8, MISMATCH: 16 };
E.avy = null; E.pulse = null;
// For an exceptionally long projected row, display only a marked window onto the text.
// The reader, point, selections and copies still use the full row.
const EXCERPT_ROW_UNITS = 2048;
const EXCERPT_SYNTAX_UNITS = 64 * 1024;
function excerptColumn(t: Rope, p: number) {
  const s = t.lineStart(t.lineOf(p));
  // Avoid measuring the unseen prefix of an exceptional row; use its UTF-16 column instead.
  return p - s > EXCERPT_ROW_UNITS ? p - s : column(t, p);
}
function markRegion(t: EdBuffer['rope'], { pt, mark: anchor, markActive, visual }: EdRenderCursor,
                    from: number, to: number, mark: (a: number, z: number, f: number) => void, projected: boolean) {
  if (anchor === null || (!visual && !markActive)) return;
  const s = Math.min(pt, anchor), e = Math.max(pt, anchor), n = t.length;
  if (visual === 'char') mark(s, Math.min(e + 1, n), FLAG.REGION);
  else if (visual === 'line') mark(bol(t, s), Math.min(n, eol(t, e) + 1), FLAG.REGION);
  else if (visual === 'block') {
    if (e < from || s >= to) return;
    const col = projected ? excerptColumn : column;
    const pc = col(t, pt), mc = col(t, anchor), c1 = Math.min(pc, mc), c2 = Math.max(pc, mc);
    for (let ls = bol(t, Math.max(s, from)); ls <= e && ls < to; ) {
      const le = eol(t, ls), start = projected ? Math.max(ls, from) : ls;
      let c = start === ls ? 0 : col(t, start);
      for (let k = start, end = projected ? Math.min(le, to) : le; k < end; k++) { const w = t.charCodeAt(k) === 9 ? ((c + 8) & ~7) - c : 1; if (c + w - 1 >= c1 && c <= c2) mark(k, k + 1, FLAG.REGION); c += w; }
      if (le >= n) break; ls = le + 1;
    }
  } else mark(s, e, FLAG.REGION);
}
/* Display flags for the text from FROM to TO only; the array is indexed from FROM. */
function computeFlags(b: EdBuffer, opts: EcRenderOpts, from: number, to: number) {
  const t = b.rope, flags = new Uint8Array(to - from + 1);
  const mark = (a: number, z: number, f: number) => { a = Math.max(a, from); z = Math.min(z, to); for (let k = a; k < z; k++) flags[k - from] |= f; };
  const primary = opts.primaryRegion === undefined ? b : opts.primaryRegion;
  if (primary) markRegion(t, primary, from, to, mark, !!b.excerptList);
  if (opts.cursors) for (const cursor of opts.cursors) markRegion(t, cursor, from, to, mark, !!b.excerptList);
  const paintSearch = (owner: EdBuffer, current: EdSearchPaint['current'], lazy: EdSearchPaint['spans'] | EdIsearch) => {
    let lo = from, hi = to, paint = mark;
    if (owner !== b) {
      const range = owner.excerpt?.source === b ? activeExcerpt(owner)?.range : null;
      if (!range) return;
      lo = excerptLogical(range, from, true)!;
      hi = excerptLogical(range, to, true)!;
      if (lo >= hi) return;
      const map = range.projection, start = range.start;
      paint = (s, e, flag) => {
        if (!map) { mark(start + s, start + e, flag); return; }
        s = Math.max(s, lo); e = Math.min(e, hi);
        if (s >= e) return;
        // A logical span is contiguous only within a source row; skip each removed prefix.
        for (let i = map.lineAt(s), row = map.at(i); ; ) {
          const next = ++i < map.count ? map.at(i) : null;
          const z = next ? Math.min(e, next.logical) : e;
          const offset = start + row.source - row.logical;
          mark(offset + s, offset + z, flag);
          if (!next || z === e) break;
          s = z; row = next;
        }
      };
    }
    if (Array.isArray(lazy)) {
      for (const [s, e] of lazy) paint(s, e, FLAG.LAZY);
    } else if (lazy.literalCase) {
      lo = Math.max(lo, owner.restriction?.s ?? 0);
      hi = Math.min(hi, owner.restriction?.e ?? owner.rope.length);
      if (lo < hi) for (const [s, e] of Ed.searchLiteralSpans(owner.rope, lazy.str, lo, hi, 3000, lazy.literalCase)) paint(s, e, FLAG.LAZY);
    }
    if (current) paint(...current, FLAG.MATCH);
  };
  const paint = opts.search;
  if (paint && paint.b.ver === paint.ver && paint.b.restriction === paint.restriction && (!paint.option || truthy(L.get(paint.option)))) {
    paintSearch(paint.b, paint.current, paint.spans);
  }
  const search = opts.isearch;
  if (search?.str && search.ver === search.b.ver)
    paintSearch(search.b, search.failing ? null : search.match, search);
  if (opts.current) mark(opts.current[0], opts.current[1], FLAG.MATCH);
  return flags;
}
const CLOSER: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
function parenFlags(b: EdBuffer, cls: ArrayLike<number>, flags: Uint8Array, onChar: boolean | undefined, from: number, to: number) {
  const t = b.rope, p = b.pt, c0 = t.charAt(p);
  let k = -1;
  /* ( ), [ ] and { } are counted as one kind (matchParen), so a pair that does not match, ( with ], shows as a
     mismatch, as show-paren-mode does. */
  const close = (c: string) => c === ')' || c === ']' || c === '}';
  if (onChar && cls[p] === C.PAR) k = p;
  else if (p > 0 && close(t.charAt(p - 1)) && cls[p - 1] === C.PAR) k = p - 1;
  else if (!close(c0) && cls[p] === C.PAR) k = p;
  const set = (i: number, f: number) => { if (i >= from && i < to) flags[i - from] |= f; };
  if (k >= 0) {
    const o = matchParen(t, cls, k);
    if (o === null || o === undefined || CLOSER[t.charAt(Math.min(k, o))] !== t.charAt(Math.max(k, o))) set(k, FLAG.MISMATCH);
    else { set(k, FLAG.PAREN); set(o, FLAG.PAREN); }
  }
}
function spanClass(cls: string, f: number) {
  let cn = cls;
  if (f & FLAG.REGION) cn += ' rg'; if (f & FLAG.LAZY) cn += ' lz'; if (f & FLAG.MATCH) cn += ' im';
  if (f & FLAG.PAREN) cn += ' pm'; if (f & FLAG.MISMATCH) cn += ' px';
  const d = (f >> 5) & 7; if (d) cn += ' d' + (d - 1);
  return cn.trim();
}
/* Folds: B.folds is a sorted list of closed {s, e} ranges, S the end of the line that stays
   shown and E the end of the last hidden line. The lines that start after S and at or before E are
   not shown; the line that ends at S shows an ellipsis in their place. */
function foldAt(folds: EdFold[], ls: number) {
  let lo = 0, hi = folds.length - 1, f: EdFold | null = null;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (folds[m].s < ls) { f = folds[m]; lo = m + 1; } else hi = m - 1; }
  return f && ls <= f.e ? f : null;
}
function foldEndingAt(folds: EdFold[], le: number) {
  let lo = 0, hi = folds.length - 1;
  while (lo <= hi) { const m = (lo + hi) >> 1, s = folds[m].s; if (s === le) return folds[m]; if (s < le) lo = m + 1; else hi = m - 1; }
  return null;
}
const foldsOf = (b: EdBuffer) => b.folds && b.folds.length ? b.folds : null;
function revealFold(b: EdBuffer, p: number) {
  const folds = foldsOf(b), f = folds && foldAt(folds, bol(b.rope, p));
  if (!f) return false;
  publishClosedFolds(b, folds!.filter(x => x !== f));
  scheduleRender(); return true;
}
function clearFoldWindowCaches(b: EdBuffer, f: EdFrame | null) {
  for (const w of leaves((f || E.implicit).wroot)) if (w.buffer === b) {
    w._lcache = w._mcache = null;
    if (f) f._rkey = null;
  }
}
function setBufferFolds(b: EdBuffer, ranges: readonly EdFoldRange[]) {
  if (!Array.isArray(ranges)) throw new TypeError('Expected an array of fold ranges');
  // Read caller properties before validating: a getter can resize the input or edit the buffer.
  const n = ranges.length;
  if (!Number.isInteger(n) || n < 0) throw new RangeError('Expected a non-negative integer fold array length');
  if (n === 0 && !b._ownerFolds && !foldsOf(b)) return;
  const folds = new Array<EdFold>(n);
  for (let i = 0; i < n; i++) {
    const { s, e } = ranges[i];
    folds[i] = { s, e, owner: true };
  }
  const r = b.rope;
  let prev = -1;
  for (let i = 0; i < n; i++) {
    const { s, e } = folds[i];
    if (!Number.isInteger(s) || !Number.isInteger(e) || s <= prev || e <= s || e >= r.length ||
        r.charCodeAt(s) !== 10 || r.charCodeAt(e) !== 10)
      throw new RangeError(`Invalid fold at index ${i}: expected ordered, disjoint newline offsets`);
    prev = e;
  }
  b._ownerFolds = folds.length ? folds : undefined;
  publishClosedFolds(b, folds);
  b._foldCatalogueGeneration = (b._foldCatalogueGeneration || 0) + 1;
  clearFoldWindowCaches(b, null);
  for (const f of E.frames) clearFoldWindowCaches(b, f);
  scheduleRender();
}
function getBufferFolds(b: EdBuffer): EdFoldRange[] {
  return b.folds ? b.folds.map(({ s, e }) => ({ s, e })) : [];
}
/* Lines hidden by F, counted once: an edit inside a fold removes it and one before it shifts it. */
function foldLines(b: EdBuffer, f: EdFold) { if (f.n === undefined) f.n = lineNoB(b, f.e) - lineNoB(b, f.s); return f.n; }
/* Hidden lines before each fold, cumulative, so a shown line number is a binary search away.
   Changing the closed list bumps _foldVer; an edit before a mode fold only shifts it. */
function foldPrefix(b: EdBuffer, F: EdFold[]) {
  let c = b._foldPre;
  if (!c || c.ver !== b._foldVer || c.n !== F.length) {
    const pre = new Int32Array(F.length + 1);
    for (let i = 0; i < F.length; i++) pre[i + 1] = pre[i] + foldLines(b, F[i]);
    c = b._foldPre = { ver: b._foldVer, n: F.length, pre };
  }
  return c.pre;
}
function publishClosedFolds(b: EdBuffer, closed: EdFold[]) {
  b.folds = closed;
  b._foldVer = (b._foldVer || 0) + 1;
  if (closed.length) foldPrefix(b, closed);
  else b._foldPre = undefined;
}
/* Line numbers that count shown lines only: the line of P, or of the headline that hides it. */
function visibleLineNo(b: EdBuffer, p: number) {
  const F = foldsOf(b); if (!F) return lineNoB(b, p);
  const pre = foldPrefix(b, F);
  let lo = 0, hi = F.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (F[mid].s < p) lo = mid + 1; else hi = mid; }
  if (lo > 0 && p <= F[lo - 1].e) return lineNoB(b, F[lo - 1].s) - pre[lo - 1];
  return lineNoB(b, p) - pre[lo];
}
/* Start of the Nth shown line. */
function visibleLineStart(b: EdBuffer, n: number) {
  const F = foldsOf(b); if (!F) return lineStartB(b, n);
  const pre = foldPrefix(b, F);
  let lo = 0, hi = F.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (lineNoB(b, F[mid].s) - pre[mid] < n) lo = mid + 1; else hi = mid; }
  return lineStartB(b, n + pre[lo]);
}
function vLineNo(b: EdBuffer, p: number) {
  return visibleLineNo(b, p) - (b.restriction ? visibleLineNo(b, b.restriction.s) - 1 : 0);
}
function vLineStart(b: EdBuffer, n: number) {
  const q = b.restriction;
  return q ? Math.min(bol(b.rope, q.e), visibleLineStart(b, n + visibleLineNo(b, q.s) - 1)) : visibleLineStart(b, n);
}
function vLineCount(b: EdBuffer) {
  if (b.restriction) return vLineNo(b, b.restriction.e);
  const F = foldsOf(b); if (!F) return lineCountB(b); return lineCountB(b) - foldPrefix(b, F)[F.length];
}
const BYTE_CLASS_COUNT = 256;
// Compare by index: array iteration methods such as every() skip sparse slots.
function sameClassNames(a: string[], b: string[]) {
  const n = Math.min(BYTE_CLASS_COUNT, Math.max(a.length, b.length));
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
}
/* Render the lines of B from the line at O.from, at most O.count lines (every line when o.lines is
   false: the minibuffer). Span offsets are relative to the line start, so an edit changes only the
   lines it touches. Returns [{o, n, cl, html}], or one HTML string without lines.
   With o.cache (a Map from the previous render of the same window), the html of a line whose
   inputs (text, classes, flags, depths, the cursor) did not change is reused instead of being
   built again from spans; the Map of the lines just rendered is returned as .cache.
   With o.runs (DT0, the display seam), each line instead carries .text (its text, no newline) and .runs,
   the same spans as data for a backend that is not a page (display.ts): {s, e, cls} with offsets from the
   line start and the class string of the span, plus k: 'cur' or 'secondary' (e === s at the end of a line),
   'avy' and 'ell' (t: the label or the fold ellipsis shown instead), 'eol' (the region past the end).
   The two never share a cache; o.html === false skips the html. */
/* A property supplies the same segment classifier as a git row: class IDs and
   their names, consumed once for HTML and grid runs. Preserve the active lexer
   outside the styled text. A frame's own face takes precedence over edwind's. */
function textFaceSegment(b: EdBuffer, from: number, to: number, lisp: ArrayLike<number> | null, base: EcLexSeg | null) {
  let result: { cls: Uint8Array | Uint32Array; names: string[] } | undefined;
  const paint = (spans: EdTextSpan[] | undefined, offset = 0, a = from, z = to) => {
    if (!spans?.length) return;
    const lo = a + offset, hi = z + offset, first = firstSpan(spans, lo);
    if (first === spans.length || spans[first].s >= hi) return;
    const names = base?.names ?? CLS_NAMES;
    const index = (name: string) => {
      const { names } = result!;
      let n = names.indexOf(name);
      if (n < 0) {
        n = names.push(name) - 1;
        if (n === BYTE_CLASS_COUNT) result!.cls = Uint32Array.from(result!.cls);
      }
      return n;
    };
    if (!result) {
      result = { cls: new Uint8Array(to - from), names: names.slice(0, BYTE_CLASS_COUNT) };
      const classes = base?.cls ?? lisp, offset = base ? 0 : from;
      if (classes instanceof Uint8Array || classes instanceof Uint8ClampedArray)
        result.cls.set(classes.subarray(offset, offset + to - from));
      else if (classes) for (let i = 0; i < to - from; i++) {
        const c = classes[i + offset] || 0, id = c < BYTE_CLASS_COUNT ? c : index(names[c] || '');
        result.cls[i] = id;
      }
    }
    for (let i = first; i < spans.length && spans[i].s < hi; i++) {
      const r = spans[i], id = index(String(r.value));
      result.cls.fill(id, Math.max(a, r.s - offset) - from, Math.min(z, r.e - offset) - from);
    }
  };
  if (b.excerpt) {
    const body = activeExcerpt(b)?.range, source = b.excerpt.source;
    if (body && source) {
      const m = body.projection, faces = source.textProperties?.get('face');
      if (readableExcerptDraft(b) && (source.serverFaces?.length || faces?.length)) {
        for (let p = from, end = p; p < to; p = end) {
          const at = excerptSourcePoint(b, p);
          end = p + 1;
          if (at === null) continue;
          while (end < to && excerptSourcePoint(b, end) === at + end - p) end++;
          paint(source.serverFaces, at - p, p, end);
          paint(faces, at - p, p, end);
        }
      } else if (!m) { paint(source.serverFaces, body.start); paint(faces, body.start); }
      else if (source.serverFaces?.length || faces?.length) {
        for (let p = from, i = m.lineAt(from); p < to; i++) {
          const l = m.at(i), end = Math.min(to, i + 1 < m.count ? m.at(i + 1).logical : m.length);
          if (end <= p) break;
          paint(source.serverFaces, body.start + l.source - l.logical, p, end);
          paint(faces, body.start + l.source - l.logical, p, end);
          p = end;
        }
      }
    }
  }
  paint(b.serverFaces); paint(b.textProperties?.get('face'));
  return result ?? base;
}
/* Read each owner in its own coordinates, and intern its resulting face names for the view.
   The same classifier feeds HTML and grid runs. A cold lexer may spend a bounded amount on real
   source context; if exact context cannot be obtained, it leaves syntax plain, but still displays
   explicit faces. Never parse the composition or join an entire large owner to get its context. */
function excerptListFaceSegment(b: EdBuffer, from: number, to: number, seg: string, budget: EdLexBudget): EcLexSeg | null {
  let classes: Uint8Array | Uint32Array | undefined;
  const names = [''], ids = new Map<string, number>();
  const rainbow = truthy(L.get('rainbow-delimiters-enabled'));
  b.excerptList!.spans(from, to, (source, at, view, len) => {
    if (!source) return;
    const end = at + len, dest = view - from;
    let lisp: ArrayLike<number> | null = null, base: EcLexSeg | null = null;
    if (!source.fileFormat?.binary && !source.minibuf) {
      if (isLisp(source)) {
        const dialect = lispDialect(source) || 'scheme';
        if (source._lv === source.ver && source._ldia === dialect && source._lc) lisp = source._lc;
        else if (source.rope.length <= budget.remaining) {
          budget.remaining -= source.rope.length;
          lisp = lexWholeLisp(source, source.rope.slice(), dialect);
        }
      } else if (hooks.lexSeg) base = hooks.lexSeg(source, at, end, seg.slice(dest, dest + len), budget) as EcLexSeg | null;
    }
    const styled = source.serverFaces || source.textProperties ? textFaceSegment(source, at, end, lisp, base) : base;
    const values = styled?.cls ?? lisp;
    if (!values) return;
    const table = styled?.names ?? CLS_NAMES, offset = styled ? 0 : at;
    const depths = rainbow && lisp ? source._ld as Uint8Array | undefined : undefined;
    let previous = '', id = 0;
    for (let i = 0; i < len; i++) {
      let name = table[values[offset + i]] || '';
      if (!name) { previous = ''; continue; }
      if (depths && name === 'pa' && lisp![at + i] === C.PAR) name += ' d' + depths[at + i];
      if (name !== previous) {
        previous = name;
        let next = ids.get(name);
        if (next === undefined) {
          next = names.push(name) - 1; ids.set(name, next);
          if (next === BYTE_CLASS_COUNT) classes = Uint32Array.from(classes!);
        }
        id = next;
      }
      (classes ??= new Uint8Array(to - from))[dest + i] = id;
    }
  });
  return classes ? { cls: classes, names } : null;
}
/* Binary is still a byte-for-byte buffer, but never lex it or walk an entire long line on redraw. */
function renderBinary(b: EdBuffer, o: EcRenderOpts): EcRendered {
  const r = b.rope, pt = o.pt ?? b.pt, pointLine = r.lineOf(pt), out: EcRendered = [];
  const from = r.lineOf(o.from ?? 0), last = r.newlines() + 1, to = Math.min(last, from + (o.count ?? 1) - 1);
  const wantHtml = !o.runs || o.html !== false, ccls = `cur ${o.cursorClass || ''}${o.active ? '' : ' ghost'}`;
  let ls = r.lineStart(from);
  for (let ln = from; ln <= to; ln++) {
    const next = ln < last ? r.lineStart(ln + 1) : r.length;
    const end = ln < last ? next - 1 : next, cl = ln === pointLine;
    const start = cl && pt - ls >= 256 ? pt - 128 : ls;
    const text = r.slice(start, Math.min(end, start + 256)).replace(/[\x00-\x1f\x7f-\x9f]/g, ch => {
      const c = ch.charCodeAt(0); return c < 32 ? String.fromCharCode(0x2400 + c) : c === 127 ? '␡' : '·';
    });
    const n = o.numbers ? (o.numbers === 'relative' && !cl ? Math.abs(ln - pointLine) : ln) : null;
    const at = cl ? pt - start : -1;
    const faces = b.textProperties || b.serverFaces ? textFaceSegment(b, start, start + text.length, null, null) : null;
    const runs: EdRun[] = [];
    let markup = '';
    for (let s = 0; s < text.length || s === at; ) {
      const cursor = s === at, id = faces?.cls[s] ?? 0, face = faces?.names[id] || '';
      let e = cursor ? Math.min(s + 1, text.length) : s < at ? at : text.length;
      if (!cursor && faces) { let j = s + 1; while (j < e && faces.cls[j] === id) j++; e = j; }
      const cls = cursor ? ccls + (face ? ' ' + face : '') : face;
      if (o.runs) runs.push(cursor ? { s, e, cls, k: 'cur' } : { s, e, cls });
      if (wantHtml) markup += `<span${cls ? ` class="${cls}"` : ''} data-o="${s}"${cursor ? ` data-len="${e - s}"` : ''}>${esc(text.slice(s, e) || ' ')}</span>`;
      if (e === s) break;
      s = e;
    }
    out.push({ o: start, n, cl, html: wantHtml ? markup : undefined, text, runs, pulse: false });
    ls = next;
  }
  out.seg = out.map(l => l.text).join('\n');
  return out;
}
let KBUF = new Uint16Array(1024);
let wideKeys = new Uint32Array(0);
type EcExcerptRows = { from: number; to: number; count: number; left?: boolean; right?: boolean; budget: EdLexBudget };
function renderExcerptList(b: EdBuffer, o: EcRenderOpts): EcRendered {
  const r = b.rope, q = b.restriction, n = q?.e ?? r.length, min = q?.s ?? 0;
  const pt = o.pt ?? b.pt, folds = !o.unfolded && foldsOf(b);
  const limit = o.count || Infinity, budget = { remaining: EXCERPT_SYNTAX_UNITS };
  let p = Math.max(min, bol(r, Math.max(min, Math.min(o.from || 0, n))));
  if (folds) { const f = foldAt(folds, p); if (f) p = Math.min(n, f.e + 1); }
  let from = p, to = p, count = 0, out: EcRendered | undefined;
  const add = (rows: EcExcerptRows) => {
    const part = renderText(b, o, rows) as EcRendered;
    if (!out) { out = part; return; }
    const seg = out.seg!;
    out.seg = seg + (out.length && part.length && !seg.endsWith('\n') ? '\n' : '') + part.seg!;
    for (const row of part) out.push(row);
    out.hasWidgets ||= part.hasWidgets;
    // Names in a segment's row cache are specific to that segment.
    out.cache = null;
  };
  const flush = () => { if (count) { add({ from, to, count, budget }); count = 0; } };
  for (let i = 0; i < limit; i++) {
    const e = Math.min(n, eol(r, p));
    if (e - p > EXCERPT_ROW_UNITS) {
      flush();
      const lead = Math.min(32, Math.max(4, Math.floor((o.excerptCols || 80) / 4)));
      let s = pt > p + lead && pt <= e ? pt - lead : p;
      if (s > p && (r.codePointAt(s - 1) ?? 0) > 0xffff) s--;
      let z = Math.min(e, s + EXCERPT_ROW_UNITS);
      if (z < e && (r.codePointAt(z - 1) ?? 0) > 0xffff) z--;
      add({ from: s, to: z < e ? z : Math.min(n, e + 1), count: 1, left: s > p, right: z < e, budget });
    } else {
      if (!count) from = p;
      to = Math.min(n, e + 1); count++;
    }
    if (e >= n) break;
    p = e + 1;
    if (folds) {
      const f = foldAt(folds, p);
      if (f) { flush(); p = f.e + 1; if (p > n) break; }
    }
  }
  flush();
  return out!;
}
function renderBuffer(b: EdBuffer, o: EcRenderOpts & { runs: true }): EcRendered;
function renderBuffer(b: EdBuffer, o: EcRenderOpts): EcRendered | string;
function renderBuffer(b: EdBuffer, o: EcRenderOpts) {
  hooks.prepareBuffer?.(b);
  if (b.fileFormat?.binary) return renderBinary(b, o);
  return b.excerptList && o.lines !== false ? renderExcerptList(b, o) : renderText(b, o);
}
function renderText(b: EdBuffer, o: EcRenderOpts, excerpt?: EcExcerptRows) {
  const r = b.rope, lines = o.lines !== false, q = lines ? b.restriction : undefined;
  const n = Math.min(q?.e ?? r.length, r.length), pt = o.pt === undefined ? b.pt : o.pt;
  const curLine = lines ? lineNoB(b, pt) : 1;
  const folds = lines && !o.unfolded ? foldsOf(b) : null;
  const min = Math.min(q?.s ?? 0, n);
  let ls = excerpt?.from ?? (lines ? Math.max(min, bol(r, Math.max(min, Math.min(o.from || 0, n)))) : 0);
  if (folds && !excerpt) { const f = foldAt(folds, ls); if (f) ls = Math.min(n, f.e + 1); }
  const count = excerpt?.count ?? (lines ? (o.count || 1e9) : 1e9);
  let endPos = excerpt?.to ?? ls;
  for (let p = ls, cnt = 0; !excerpt && cnt < count; cnt++) {
    const le = eol(r, p); endPos = Math.min(n, le + 1); if (le >= n) { endPos = n; break; }
    p = le + 1;
    if (folds) { const f = foldAt(folds, p); if (f) { p = f.e + 1; if (p > n) { endPos = n; break; } } }
  }
  const from = ls, to = endPos;
  /* Work on the shown lines only: SEG is the text from FROM to TO, and t reads it with buffer positions. */
  const seg = r.slice(from, to);
  const t = { charAt: (k: number) => seg.charAt(k - from), slice: (a: number, z: number) => seg.slice(a - from, z - from) };
  const eolS = (p: number) => { const q = seg.indexOf('\n', p - from); return q < 0 ? to : q + from; };
  const cls = !b.excerptList && isLisp(b) && !b.minibuf ? lexOf(b, true) : null;
  /* A mode's own lexer (hooks.lexSeg) classifies the shown segment: ECLS is indexed from FROM
     and named by its own table. */
  const modeSeg = b.excerptList ? excerptListFaceSegment(b, from, to, seg, excerpt?.budget ?? { remaining: EXCERPT_SYNTAX_UNITS })
    : !cls && lines && hooks.lexSeg ? hooks.lexSeg(b, from, to, seg) as EcLexSeg : null;
  const ext = b.textProperties || b.serverFaces || b.excerpt ? textFaceSegment(b, from, to, cls, modeSeg) : modeSeg;
  const ecls = ext ? ext.cls : null, names = ext ? ext.names : CLS_NAMES;
  const ellT = folds ? String(hooks.ellipsis ? hooks.ellipsis(b) : '...') : '';
  const adornments = lines ? hooks.lineAdornments?.(b) : undefined;
  const ell = folds ? `<span class="fold-ellipsis">${esc(ellT)}</span>` : '';
  const flags = computeFlags(b, o, from, to);
  if (cls && o.active) parenFlags(b, cls, flags, o.onChar, from, to);
  const depths = cls && b._ld && truthy(L.get('rainbow-delimiters-enabled')) ? b._ld as Uint8Array : null;
  const last = lastLineStart(r);
  let secondaryPoints: number[] | undefined;
  if (o.cursors) for (const c of o.cursors) if (c.pt !== pt && c.pt >= from && c.pt <= to) (secondaryPoints ??= []).push(c.pt);
  secondaryPoints?.sort((a, z) => a - z);
  const showPhantom = o.phantom || pt === n || n === 0 || secondaryPoints?.at(-1) === n || o.showJobEnd;
  const out: EcRendered = [];
  const wantRuns = !!o.runs, wantHtml = o.html !== false || !wantRuns;
  let R: EdRun[] | null = null;
  // Absolute HTML offsets and lexer IDs wider than the packed byte are not in the row key.
  const cacheable = (lines || !wantHtml) && !o.avy && !excerpt?.left && !excerpt?.right &&
    (!ext || ecls instanceof Uint8Array || ecls instanceof Uint8ClampedArray);
  const next: EcLineCache | null = cacheable ? new Map() : null;
  let cache: EcLineCache | null = next ? o.cache || null : null;
  if (next && ext) {
    const prev = cache?.names;
    if (prev && sameClassNames(prev, names)) next.names = prev;
    else { next.names = names.slice(0, BYTE_CLASS_COUNT); cache = null; }
  }
  const cursorClass = o.cursorClass || '';
  const ckPre = next ? `${o.active ? 1 : 0}|${cursorClass.length}:${cursorClass}|${ext ? 'x' : ''}|${ellT.length}:${ellT}|`
    + (wantRuns ? (wantHtml ? 'RH|' : 'R|') : '') : '';
  let ln = lines ? lineNoB(b, ls) : 1, made = 0, vis = '';
  let cursorEnd = 0;
  for (; ls <= n && made < count; ln++, made++) {
    const le = eolS(ls);
    if (lines && ls === n && ls > 0 && !showPhantom && ls > last) break;
    // Skip points hidden by folds and take just this line's cursor offsets for the row cache.
    let cursorIndex = cursorEnd;
    if (secondaryPoints) {
      while (secondaryPoints[cursorIndex] < ls) cursorIndex++;
      cursorEnd = cursorIndex;
      while (secondaryPoints[cursorEnd] <= le) cursorEnd++;
    }
    let html = '', start = ls;
    const rel = lines ? ls : 0;
    const words = o.diffWords?.get(ls);
    let word = 0, emphasis = '';
    const widgets = wantHtml && o.widgetFrame ? globalThis.EdWidgets?.at(b, ls) : undefined;
    if (widgets?.length) out.hasWidgets = true;
    let widget = 0;
    const len = le - ls + 1, kb = lineKeys(ls, len);
    let ck: string | null = null;
    if (next && len <= 8192 && !widgets?.length) {
      let secondaryKey = '';
      for (let i = cursorIndex; i < cursorEnd; i++) secondaryKey += ',' + (secondaryPoints![i] - ls);
      const chars = kb.length === len ? kb : kb.subarray(0, len);
      ck = ckPre + (words ? words.join(',') : '') + '|' + (pt >= ls && pt <= le ? pt - ls : -1) + secondaryKey + '|' + (le < n ? 1 : 0) + (folds && foldEndingAt(folds, le) ? 'E' : '') + '|' + seg.slice(ls - from, le - from) + '\u0000' + String.fromCharCode.apply(null, chars as unknown as number[]);
      const hit = cache ? cache.get(ck) : undefined;
      if (hit !== undefined) { next.set(ck, hit); pushLine(hit, le); continue; }
    }
    if (wantRuns) R = [];
    const flush = (end: number) => {
      if (end <= start) return;
      const kk = kb[start - ls];
      const classes = spanClass(names[kk >> 8], kk & 255) + emphasis;
      if (R) R.push({ s: start - ls, e: end - ls, cls: classes });
      if (wantHtml) html += `<span class="${classes}" data-o="${start - rel}">${esc(t.slice(start, end))}</span>`;
    };
    let secondaryAt = cursorIndex < cursorEnd ? secondaryPoints![cursorIndex] : Infinity;
    for (let k = ls; k <= le; k++) {
      while (widgets && widget < widgets.length && widgets[widget].end === k) {
        flush(k);
        html += EdWidgets.html(o.widgetFrame!, b, widgets[widget++]);
        start = k;
      }
      while (words && words[word] <= k - ls) { flush(k); start = k; emphasis = ++word % 2 ? ' diff-word' : ''; }
      if (o.avy && o.avy.has(k)) {
        flush(k);
        const label = String.fromCodePoint(o.avy.get(k)!.codePointAt(0)!);
        const end = k === le ? k : Math.min(le, EvilCore.graphemeEdge(b, k, true));
        if (R) R.push({ s: k - ls, e: end - ls, cls: 'avy', k: 'avy', t: label });
        // The real cluster provides the advance (including tab stops); the next key is paint only.
        if (wantHtml) html += `<span data-o="${k - rel}" data-len="${end - k}" style="position:relative;color:transparent">${esc(t.slice(k, end))}<span class="avy" style="position:absolute;left:0;top:0;${end > k ? 'width:100%;overflow:hidden' : 'width:1ch'}">${esc(label)}</span></span>`;
        while (secondaryAt < end) secondaryAt = ++cursorIndex < cursorEnd ? secondaryPoints![cursorIndex] : Infinity;
        start = end; k = Math.max(k, end - 1); continue;
      }
      const secondary = k === secondaryAt;
      if (k === pt || secondary) {
        if (secondary) {
          do { secondaryAt = ++cursorIndex < cursorEnd ? secondaryPoints![cursorIndex] : Infinity; } while (secondaryAt === k);
        }
        flush(k);
        const atEnd = k === le, kk = kb[k - ls];
        let ccls: string;
        if (secondary) {
          const base = spanClass(names[kk >> 8], kk & 255);
          ccls = base ? `${base} cursor-secondary` : 'cursor-secondary';
        } else {
          const kc = atEnd ? '' : names[kk >>> 8] || '';
          const fk = flags[k - from] || 0;
          ccls = `cur ${cursorClass}${o.active ? '' : ' ghost'}${kc ? ' ' + kc : ''}${fk & FLAG.REGION ? ' rg' : ''}${fk & FLAG.PAREN ? ' pm' : ''}`;
        }
        ccls += emphasis;
        const width = atEnd ? 0 : (secondary || b.excerptList) && k + 1 !== pt && k + 1 !== secondaryAt && !o.avy?.has(k + 1) &&
          seg.codePointAt(k - from)! > 0xffff ? 2 : 1;
        if (R) R.push({ s: k - ls, e: k - ls + width, cls: ccls, k: secondary ? 'secondary' : 'cur' });
        if (wantHtml) html += `<span class="${ccls}" data-o="${k - rel}" data-len="${width}">${atEnd ? ' ' : esc(width === 1 ? t.charAt(k) : t.slice(k, k + width))}</span>`;
        start = k + width;
        if (!atEnd) { k += width - 1; continue; }
        if (!secondary) continue;
      }
      if (k === le) {
        flush(k);
        if (!excerpt?.right && !secondary && le < n && (flags[le - from] & FLAG.REGION)) { if (R) R.push({ s: le - ls, e: le - ls, cls: 'rg eolsel', k: 'eol', t: ' ' }); if (wantHtml) html += `<span class="rg eolsel" data-o="${le - rel}"> </span>`; }
        if (folds && foldEndingAt(folds, le)) { if (R) R.push({ s: le - ls, e: le - ls, cls: 'fold-ellipsis', k: 'ell', t: ellT }); if (wantHtml) html += ell; }
        break;
      }
      if (k > start && kb[k - ls] !== kb[start - ls]) { flush(k); start = k; }
    }
    const val: EcLineVal = !R ? html : wantHtml ? { html, runs: R } : R;
    if (ck !== null) next!.set(ck, val);
    pushLine(val, le);
  }
  /* Pack a single row for comparing adjacent spans and for the content-keyed cache.
     With no lexer or property faces the flags already are the complete keys. */
  function lineKeys(ls: number, len: number) {
    const off = ls - from;
    if (!ecls && !cls) return flags.subarray(off, off + len);
    let kb: Uint16Array | Uint32Array;
    if (ecls && !cacheable && !(ecls instanceof Uint8Array || ecls instanceof Uint8ClampedArray)) {
      if (wideKeys.length < len) wideKeys = new Uint32Array(len + (len >> 1) + 1024);
      kb = wideKeys;
    } else {
      if (KBUF.length < len) KBUF = new Uint16Array(len + (len >> 1) + 1024);
      kb = KBUF;
    }
    for (let i = 0; i < len; i++) {
      const k = ls + i, style = ecls ? ecls[off + i] || 0 : k < n ? cls![k] : 0;
      kb[i] = (style << 8) | flags[off + i] | (depths && cls![k] === C.PAR ? (depths[k] + 1) << 5 : 0);
    }
    return kb;
  }
  function pushLine(val: EcLineVal, le: number) {
    const adornment = adornments?.get(le);
    if (folds || adornments || excerpt?.left || excerpt?.right) vis += (excerpt?.left ? '…' : '') + seg.slice(ls - from, le - from)
      + (excerpt?.right ? '…' : '') + (folds && foldEndingAt(folds, le) ? ellT : '') + (adornment?.text || '') + seg.slice(le - from, le - from + 1);
    const extra = adornment ? { s: le - ls, e: le - ls, cls: adornment.error ? 'scheme-error' : 'scheme-result', k: 'virtual', t: adornment.text } : null;
    const suffix = extra && wantHtml ? `<span class="${extra.cls}" data-o="${extra.s}" data-len="0">${esc(extra.t)}</span>` : '';
    const marker = (p: number) => `<span class="fold-ellipsis" data-o="${p}" data-len="0" aria-label="Text omitted from this display row">…</span>`;
    const prefix = excerpt?.left && wantHtml ? marker(0) : '';
    const tail = excerpt?.right && wantHtml ? marker(le - ls) : '';
    const num = o.numbers ? (o.numbers === 'relative' && ln !== curLine ? Math.abs(ln - curLine) : ln) : null;
    const row: EcLine = { o: ls, n: num, cl: ln === curLine, html: undefined, pulse: o.pulse === ls };
    if (excerpt) row.end = le;
    if (wantHtml) row.html = prefix + (wantRuns ? (val as EcLineBoth).html : val as string) + suffix + tail;
    if (wantRuns) {
      let runs = wantHtml ? (val as EcLineBoth).runs : val as EdRun[];
      if (extra) runs = runs.concat(extra);
      if (excerpt?.left) runs = [{ s: 0, e: 0, cls: 'fold-ellipsis', k: 'virtual', t: '…' }, ...runs];
      if (excerpt?.right) runs = runs.concat({ s: le - ls, e: le - ls, cls: 'fold-ellipsis', k: 'virtual', t: '…' });
      row.runs = runs; row.text = seg.slice(ls - from, le - from);
    }
    out.push(row);
    ls = le >= n ? n + 1 : le + 1;
    if (folds && ls <= n) { const f = foldAt(folds, ls); if (f) { ls = f.e + 1; if (ls > n) ls = n + 1; else ln = lineNoB(b, ls) - 1; } }
  }
  if (b._ownerFolds && folds) completeOwnerIndicators(out, folds, from, to, pt, o.avy, ell, ellT);
  if (lines || wantRuns) { out.seg = folds || adornments || excerpt?.left || excerpt?.right ? vis : seg; out.cache = next; return out; }
  return out.map(x => x.html).join('\n');
}
/* The native renderer gives the heading newline to point or an Avy label instead of the ellipsis.
   Only those offsets need an extra indicator. Leave the native cached HTML and runs untouched. */
function completeOwnerIndicators(out: EcRendered, folds: EdFold[], from: number, to: number, pt: number,
                                 avy: EcRenderOpts['avy'], html: string, text: string) {
  function add(p: number) {
    if (p < from || p >= to || !foldEndingAt(folds, p)?.owner) return;
    // Closed folds are disjoint: a heading newline in the rendered interval belongs to a visible row.
    const line = out.findLast(row => row.o <= p)!;
    if (line.html !== undefined) line.html += html;
    if (line.runs) line.runs = line.runs.concat({ s: p - line.o, e: p - line.o, cls: 'fold-ellipsis', k: 'ell', t: text });
  }
  add(pt);
  if (avy) for (const p of avy.keys()) if (p !== pt) add(p);
}
let inlineGhostStyled = false;
function inlineGhostLine(ghost: string, cursorClass: string) {
  if (!inlineGhostStyled) {
    host.page.addStyle('edwin-inline-ghost-style', `
:where(.edwin-frame, #frame) .inline-ghost { color: var(--ed-dim, var(--dim, #595959)); }
:where(.edwin-frame, #frame) .inline-ghost [data-ghost] { unicode-bidi: isolate; }
:where(.edwin-frame, #frame) .inline-ghost [data-ghost]::before { content: attr(data-ghost); }
`);
    inlineGhostStyled = true;
  }
  // Generated content takes up space but contributes no text nodes to buffer ranges or selections.
  // Give the cursor its own glyph at the start of the preview, not on the displaced real suffix.
  const first = String.fromCodePoint(ghost.codePointAt(0)!);
  const head = esc(first === '\n' ? ' ' : first);
  const tail = esc((first === '\n' ? ghost : ghost.slice(first.length)) + (ghost.endsWith('\n') ? '\u200b' : ''));
  const visual = `<span class="cur ${cursorClass}" data-ghost="${head}"></span>${tail ? `<span data-ghost="${tail}"></span>` : ''}`;
  return (html: string) => html.replace(/<span class="cur ([^"]*)" data-o="(\d+)" data-len="(\d+)">([^<]*)<\/span>/,
    (_match, classes: string, offset: string, length: string, text: string) => {
      const suffix = length === '0' ? '' : `<span class="${classes.slice(cursorClass.length).trim()}" data-o="${offset}" data-len="${length}">${text}</span>`;
      return `<span class="inline-ghost" aria-hidden="true" data-o="${offset}" data-len="0">${visual}</span>${suffix}`;
    });
}
function syncLines(view: EcView, lines: EcDiffLine[], preview?: (html: string) => string) {
  const kids = view.children as HTMLCollectionOf<EcLineEl>;
  /* When the window scrolls, the line at index i is the one that was at i+1 (or i-1): its element
     is moved into place rather than refilled, since parsing innerHTML costs more than the rest. */
  let byO: Map<number | undefined, EcLineEl> | null = null;
  for (let i = 0; i < lines.length; i++) {
    const L0 = lines[i];
    const html = preview && L0.cl && L0.html ? preview(L0.html) : L0.html;
    let el = kids[i];
    if (!el || el._o !== L0.o) {
      /* Only the elements from this index on are candidates: the earlier ones hold their lines. */
      if (byO === null) { byO = new Map(); for (let j = i; j < kids.length; j++) byO.set(kids[j]._o, kids[j]); }
      const m = byO.get(L0.o);
      if (m && m !== el && m._h === html) { view.insertBefore(m, el || null); el = m; }
      else if (!el) { el = view.ownerDocument.createElement('div'); view.appendChild(el); }
    }
    if (byO !== null) byO.delete(el._o);
    if (el._h !== html) { el.innerHTML = html!; el._h = html; }
    /* Compare against values kept on the element: reading className and dataset costs more. */
    const cn = (L0.cl ? 'ln cl' : 'ln') + (L0.pulse ? ' pulse' : '') + (L0.tone ? ' ' + L0.tone : '');
    if (el._cn !== cn) { el.className = cn; el._cn = cn; }
    if (el._o !== L0.o) { el.dataset.o = String(L0.o); el._o = L0.o; }
    if (el._end !== L0.end) el._end = L0.end;
    if (el._n !== L0.n) { if (L0.n === null) el.removeAttribute('data-n'); else el.dataset.n = String(L0.n); el._n = L0.n; }
  }
  while (kids.length > lines.length) view.removeChild(view.lastChild!);
}
/* Scrolling moves the window start by whole lines, as in Emacs; the view itself never scrolls. */
function scrollWindow(w: EdWindow, lines: number) {
  const b = w.buffer, cur = vLineNo(b, w.start), total = vLineCount(b);
  const target = Math.max(1, Math.min(total, cur + lines));
  w.start = vLineStart(b, target);
  w._wrapStart = undefined;
}
function onScroll(w: EdWindow) { void w; }
/* The place of W's text between the first and the last line which narrowing and folds leave to show. */
function percent(w: EdWindow) {
  const b = w.buffer, line = (n: number) => lineNoB(b, vLineStart(b, n)), e = b.restriction?.e ?? b.rope.length;
  // A newline ends the last line, it does not begin another.
  const top = line(1), end = line(vLineNo(b, e > (b.restriction?.s ?? 0) && b.rope.charCodeAt(e - 1) === 10 ? e - 1 : e));
  const first = lineNoB(b, w.start), lastShown = w.lastLine || first;
  if (first <= top && lastShown >= end) return 'All';
  if (first <= top) return 'Top';
  if (lastShown >= end) return 'Bot';
  return Math.round((first - top) / Math.max(1, end - top) * 100) + '%';
}
function lineHeight() { return metrics(E.sel!).lh; }
/* Geometry of a window's text view. The style-derived parts (line height, character width,
   padding) are cached until the view's classes or the font (E.metricsGen, bumped by the face
   commands and on web-font loads) change, since getComputedStyle and the probe force style work.
   The size is cached too, against E.sizeGen: the view's box only changes with the frame (a window
   resize, a split), the echo area above it or the view's own classes, and each of those bumps the
   generation; a ResizeObserver catches what they miss (a wrapping modeline, an echo area that
   changed after the windows were drawn) and redraws. Reading
   the size on every render forced a layout of the lines the previous render had changed, which
   cost more than the rest of redisplay together. With long lines truncated the view can grow a
   scrollbar as its content changes, so the size is read every time then. */
E.metricsGen = 0; E.sizeGen = 0;
host.page.onFontsLoaded(() => { E.metricsGen++; render(); });
function sizeChanged() { E.sizeGen!++; }
/* A render from inside a frame callback (an animation frame, a resize observer, a media query
   change): the layout is computed in this frame anyway, so overlays place themselves at once
   instead of a frame late (E.inFrame). */
function frameRender() { E.inFrame = true; try { render(); } finally { E.inFrame = false; } }
host.page.onResize(sizeChanged);
/* index.html's narrow-screen rule changes the text's font size and padding, which the style cache holds:
   read it again when the rule starts or stops applying. */
host.page.onMedia('(max-width: 560px)', () => { E.metricsGen++; frameRender(); });
/* The observer watches each view's border box and compares it with the one the last render read,
   whatever the generation: the echo area changes after the windows are drawn, and that resize
   would otherwise wait for the next key. A scrollbar coming or going (long lines truncated) changes
   the client size but not the box; redrawing for it changed the row count, which flipped the
   scrollbar again, every frame. */
const sizeWatch = typeof ResizeObserver === 'function' ? new ResizeObserver(entries => {
  let stale = false;
  for (const en of entries) {
    const v = en.target as EcView, m = v._win && v._win._m;
    if (!m || !v.isConnected) continue;
    if (v.offsetHeight !== m.oh0 || v.offsetWidth !== m.ow0) stale = true;
  }
  if (stale) { sizeChanged(); frameRender(); }
}) : null;
function metrics(w: EdWindow) {
  const v = w.view!, key = v.className + '|' + E.metricsGen;
  let m = w._m as EcMetrics | undefined;
  if (!m || m.key !== key) {
    const cs = v.ownerDocument.defaultView!.getComputedStyle(v);
    const probe = v.ownerDocument.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre;left:0;top:0';
    probe.textContent = '0'.repeat(64);
    v.appendChild(probe);
    /* Measured rectangles are scaled by an ancestor's transform (a card at zoom z, R9.9); the layout
       sizes (clientWidth) are not, so the measurements are divided by the scale. */
    const sc = viewScale(v);
    const ch = probe.getBoundingClientRect().width / 64 / sc;
    probe.textContent = 'iW'.repeat(32);
    const mono = Math.abs(probe.getBoundingClientRect().width / 64 / sc - ch) < 0.01;
    v.removeChild(probe);
    m = w._m = { key, sgen: -1, lh: parseFloat(cs.lineHeight) || 21, ch, mono, padT: parseFloat(cs.paddingTop) || 0, padX: (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0), nowrap: v.classList.contains('nowrap') } as EcMetrics;
  }
  if (m.sgen !== E.sizeGen || m.nowrap) {
    m.ch0 = v.clientHeight; m.cw0 = v.clientWidth; m.oh0 = v.offsetHeight; m.ow0 = v.offsetWidth; m.cw = m.cw0 - m.padX; m.top = v.clientTop + m.padT; m.oh = v.getBoundingClientRect().height / viewScale(v); m.sgen = E.sizeGen!;
  }
  return m;
}
/* The scale an ancestor's CSS transform applies to element V (1 without one). */
function viewScale(v: HTMLElement) { const ow = v.offsetWidth; if (!ow) return 1; const w = v.getBoundingClientRect().width; return w > 0 ? w / ow : 1; }
/* Whether every shown line fits on one row, judged without layout: printable ASCII and tabs only
   in a monospace font, with three columns to spare (the cursor at the line end, the end-of-line
   region mark, rounding). Anything else is measured in the DOM. */
function fitsRows(seg: string, m: EcMetrics, cols: number, nowrap: boolean) {
  if (!m.mono || !(m.ch > 0) || /[^\t\n\x20-\x7e]/.test(seg)) return false;
  if (nowrap) return true;
  const lim = cols - 3;
  if (lim <= 0) return false;
  let c = 0;
  for (let k = 0; k < seg.length; k++) {
    const x = seg.charCodeAt(k);
    if (x === 10) { c = 0; continue; }
    c = x === 9 ? (c + 8) & ~7 : c + 1;
    if (c > lim) return false;
  }
  return true;
}
function watchWindowDom(el: HTMLElement, visible: boolean) {
  for (const text of el.querySelectorAll<EcView>('.text')) {
    if (!text._win) continue;
    if (!visible && text._hasInlineAssets) {
      // Tabs retain their detached DOM. A loaded image survives URL revocation while its element
      // is retained, so remove the preview and let syncLines restore the line on reattachment.
      for (const assets of text.querySelectorAll('.inline-assets')) {
        const line = assets.parentElement as EcLineEl;
        line._h = undefined;
        line.removeChild(assets);
      }
      text._hasInlineAssets = false;
    }
    if (text._win.previewOnly) continue;
    if (visible) sizeWatch?.observe(text, { box: 'border-box' });
    else sizeWatch?.unobserve(text);
  }
}
/* Outside redisplay this lays out the real windows for geometry queries. */
function ensureWindowDom(view = E.root!) {
  const root = $('windows')!, doc = root.ownerDocument;
  const grow = (el: HTMLElement, size?: number) => {
    const value = size === undefined ? '' : String(size);
    if (el.style.flexGrow !== value) { el.style.flexGrow = value; sizeChanged(); }
  };
  const build = (node: EdWindowNode): HTMLElement => {
    if (node instanceof Window) {
      const header = headerLine(node);
      if (!node.el) {
        node.el = doc.createElement('div'); node.el.className = 'win'; node.el.dataset.wid = node.id as unknown as string;
        node.view = doc.createElement('div'); node.view.className = 'text'; node.view.setAttribute('role', 'textbox'); node.view.setAttribute('aria-multiline', 'true');
        node.ml = doc.createElement('div'); node.ml.className = 'modeline';
        node.ml.innerHTML = '<span class="ml-tag" hidden></span><span class="ml-state"></span><span class="ml-name"></span><span class="ml-pos"></span><span class="ml-mode"></span><span class="ml-extra"></span><span class="ml-sync"></span><span class="ml-job-owner" hidden></span><span class="ml-job-global" hidden></span><span class="ml-cmd"></span>';
        node.el.appendChild(node.view); node.el.appendChild(node.ml);
        (node.view as EcView)._win = node;
        if (!node.previewOnly) hooks.wireWindow?.(node);
      }
      const first = node.el.firstElementChild as EcTextEl, line = first === node.view ? null : first;
      if (header) {
        const el = line ?? doc.createElement('div') as EcTextEl;
        el.className = 'header-line';
        putText(el, header);
        if (!line) { node.el.prepend(el); sizeChanged(); }
      } else if (line) { line.remove(); sizeChanged(); }
      return node.el;
    }
    if (!node.el) { node.el = doc.createElement('div'); }
    node.el.className = 'split ' + (node as EdSplit).dir;
    const kids = (node as EdSplit).children.map(build);
    kids.forEach((kid, i) => grow(kid, (node as EdSplit).sizes?.[i]));
    // Keep children in order; move or append as needed without rebuilding their contents.
    for (let i = 0; i < kids.length; i++) if (node.el.children[i] !== kids[i]) {
      node.el.insertBefore(kids[i], node.el.children[i] || null);
      if (sizeWatch && root.contains(node.el)) watchWindowDom(kids[i], true);
      sizeChanged();
    }
    while (node.el.children.length > kids.length) {
      const child = node.el.children[node.el.children.length - 1] as HTMLElement;
      watchWindowDom(child, false);
      node.el.removeChild(child); sizeChanged();
    }
    return node.el;
  };
  const top = build(view);
  if (root.firstChild !== top) {
    watchWindowDom(root, false);
    root.textContent = ''; root.appendChild(top);
    watchWindowDom(top, true);
    sizeChanged();
  }
  while (root.children.length > 1) {
    const child = root.children[root.children.length - 1] as HTMLElement;
    watchWindowDom(child, false);
    root.removeChild(child); sizeChanged();
  }
}
/* The rows of W that show whole. */
function windowRows(w: EdWindow) { if (!w.view) return w.rows || 24; const m = metrics(w); return Math.max(1, Math.floor((m.ch0 - m.padT) / m.lh)); }
L.defvar('header-line-format', false, 'What the line above the text of a window shows: a text, a procedure that gives one, or #f for no such line. set! it for one buffer, set-default for all. The procedure is called in the buffer each time the window is drawn, so it has to be quick and cannot wait.');
localize('header-line-format').auto = true;
/* The text of that line for window W, '' for none. When the procedure fails, the error stands there. */
function headerLine(w: EdWindow) {
  const b = w.buffer, format = localValue(b, 'header-line-format');
  if (!truthy(format) || w.previewLayout || globalThis.EdSideDiff?.active(w)) return '';
  let text = format;
  if (typeof format !== 'string') {
    const current = E.current, pt = b.pt;
    E.current = b;
    if (w !== E.sel) b.pt = Math.min(w.pt, b.rope.length);
    try { text = L.apply(L.toFn(format)); }
    catch (e) { text = 'header-line-format: ' + errorText(e); }
    finally { b.pt = pt; E.current = current; }
  }
  return typeof text === 'string' ? drawn(text.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')) : '';
}
/* What window W shows this redisplay, for the page and for display.ts alike: whether it is the selected window
   of the frame being drawn, its point, Evil's look, and the options its text is rendered with. */
function windowState(w: EdWindow): EcWindowState {
  /* The selected window of a frame that is not the selected frame shows its own point (w.pt) with a ghost cursor. */
  const b = w.buffer, selected = w === E.sel && FS() === (E.frame || E.implicit);
  const look: EdLook = hooks.look ? hooks.look(b, w) : {};
  const nums = localValue(b, 'display-line-numbers');
  const numbers = w.previewLayout ? null : nums === intern('relative') ? 'relative' : truthy(nums) && nums !== NIL ? 'absolute' : null;
  const comparison = globalThis.EdSideDiff?.active(w);
  const centered = !w.previewLayout && !comparison && truthy(localValue(b, 'centered-view-enabled'));
  const nowrap = !w.previewLayout && (!!comparison || !!b.fileFormat?.binary || (truthy(localValue(b, 'truncate-lines')) && !truthy(localValue(b, 'visual-line-enabled'))));
  const active = selected && !E.mini && E.focused;
  const cursors = globalThis.EdCursors, primaryRegion = cursors?.primaryRegion(w);
  const pt = Math.min(selected ? b.pt : primaryRegion?.pt ?? w.pt, b.rope.length);
  const opts: EcRenderOpts = { active, numbers, cursorClass: look.cursor || '', onChar: look.onChar, current: hooks.schemeHighlight?.(b), isearch: selected && E.isearch?.w === w ? E.isearch : null, search: searchPreviewPaint.get(w) ?? searchPaint.get(w), pt, avy: E.avy && E.avy.win === w ? E.avy.labels as Map<number, string> : null, pulse: selected && E.pulse && (E.pulse as EcPulse).b === b ? (E.pulse as EcPulse).ls : -1, cursors: cursors?.overlays(w), primaryRegion };
  return { b, selected, look, numbers, centered, nowrap, active, pt, opts };
}
/* The first shown line (shown-line numbers: folds hide some) of a window ROWS rows tall with point on shown
   line PTLINE: the window's start, unless point left the window or a recenter (C-l, zz) is pending. */
function scrollStart(w: EdWindow, b: EdBuffer, ptLine: number, rows: number, selected: boolean) {
  if (w.start > b.rope.length) w.start = 0;
  w.start = bol(b.rope, w.start);
  let startLine = vLineNo(b, w.start);
  const rc = selected ? E.recenter : null;
  if (hooks.keepWindowStart?.(w, selected)) return startLine;
  if (rc === 'top') startLine = ptLine;
  else if (rc === 'bottom') startLine = Math.max(1, ptLine - rows + 1);
  else if (rc) startLine = Math.max(1, ptLine - Math.floor(rows / 2));
  else if (ptLine < startLine) startLine = startLine - ptLine <= 2 ? ptLine : Math.max(1, ptLine - Math.floor(rows / 2));
  else if (ptLine >= startLine + rows) startLine = ptLine - (startLine + rows) <= 1 ? ptLine - rows + 1 : Math.max(1, ptLine - Math.floor(rows / 2));
  if (selected) E.recenter = null;
  return startLine;
}
/* The modeline's fields for window W (ST from windowState), read after the window is drawn (percent needs
   w.lastLine): the Evil tag and its state, the modified mark, the buffer name, the position, the modes, the
   macro note, the sync status and the pending command. */
function modelineFields(w: EdWindow, st: EdWindowState, ptLine: number): EdModelineFields {
  const { b, look, pt, selected } = st;
  const cursorCount = (st.opts.cursors?.length ?? 0) + 1;
  const format = b.fileFormat, coding = format && (format.encoding !== 'utf-8' || format.bom)
    ? ` ${format.encoding}${format.encoding === 'utf-8' && format.bom ? '-bom' : ''}` : '';
  const store = Ed.fileStoreLabel?.(b), status = hooks.modeStatus ? hooks.modeStatus(b, FS()) : '';
  let members = '';
  if (b.excerptList) for (const owner of b.excerptList.sources()) {
    const state = owner.disk?.gone ? 'deleted on disk' : owner.disk?.conflict ? 'disk conflict' :
      owner.saving ? 'saving' : owner.disk?.merged ? 'merged on disk' : owner.modified ? 'modified' : '';
    if (state) members += `${members ? ', ' : ''}${owner.name}: ${state}`;
  }
  const unavailable = b.excerpt && !Ed.excerptBounds(b);
  const fence = !b.excerpt && !b.excerptList && hooks.fenceBody?.(b, pt);
  const embedded = fence && pt >= fence.start && pt < fence.close && accessibleFence(b, fence, physicalContentEnd(b.rope, eol(b.rope, fence.close))) && languageMode(fence.lang);
  const own = hooks.modeLine?.(b);
  if (own) return { tag: selected ? look.tag || '' : '', state: look.state || '', mark: '', name: own[0], pos: own[1], mode: '', extra: look.extra || '', sync: '', cmd: selected ? look.showcmd || '' : '' };
  return {
    tag: look.tag || '', state: look.state || '', mark: b.readOnly || unavailable ? '%%' : b.modified ? '**' : '--',
    name: unavailable ? `${b.name} [unavailable]` : b.name,
    pos: `L${foldsOf(b) ? lineNoB(b, pt) : ptLine} C${format?.binary ? pt - b.rope.lineStart(ptLine) : b.excerptList ? excerptColumn(b.rope, pt) : column(b.rope, pt)}  ${percent(w)}`,
    mode: `(${MODE_NAMES[b.mode] || b.mode}${embedded ? ' / ' + (MODE_NAMES[embedded.name] || embedded.name) : ''}${coding}${lighters(b)}${selected && E.isearch ? ' Isearch' : ''})${cursorCount > 1 ? `  ${cursorCount} cursors` : ''}`,
    extra: look.extra || '', sync: [store, status, members].filter(Boolean).join(' · '), cmd: selected ? look.showcmd || '' : '',
  };
}
/* Inline assets share their source line's buffer position. Reserve a whole number of grid rows
   for each one; the actual text wrapping and preview heights are then measured together. */
function addInlineAssets(f: EdFrame, b: EdBuffer, lines: EcRendered, width: number, rows: number, lh: number, cursors: EcRenderOpts['cursors']) {
  let found = false, used = 0;
  const drawings = globalThis.EdDrawing;
  for (const line of lines) {
    // Leave one line of overscan. Lines after that still render as text for cursor positioning,
    // but need not start fetching images until they approach the visible part of the window.
    if (used++ > rows) break;
    const assets = Ed.inlineImages?.at(f, b, line.o);
    const picture = drawings?.at(b, line.o, f);
    if (!assets?.length && !picture) continue;
    const cap = Math.max(1, Math.floor((rows - 1) / ((assets?.length ?? 0) + Number(!!picture))));
    let html = '', extra = 0;
    if (picture && !line.cl) {
      const scale = Math.min(1, width / picture.width, cap * lh / picture.height);
      const w = Math.max(1, Math.floor(picture.width * scale)), h = Math.max(1, Math.floor(picture.height * scale));
      const reserved = Math.ceil(h / lh);
      extra += reserved;
      html += `<div data-ed-drawing style="height:${reserved * lh}px"><div style="width:${w}px;height:${h}px">${drawings!.svg(picture)}</div></div>`;
    }
    if (assets) for (const asset of assets) {
      if (asset.src?.startsWith('blob:') && asset.width && asset.height) {
        const scale = Math.min(1, width / asset.width, cap * lh / asset.height);
        const w = Math.max(1, Math.floor(asset.width * scale)), h = Math.max(1, Math.floor(asset.height * scale));
        const reserved = Math.ceil(h / lh);
        extra += reserved;
        html += `<div style="height:${reserved * lh}px"><img alt="Inline image" src="${esc(asset.src)}" width="${w}" height="${h}" draggable="false"></div>`;
      } else if (asset.note) {
        extra++;
        html += `<div class="inline-image-note">${esc(asset.note)}</div>`;
      }
    }
    if (!html) continue;
    let replace = !line.cl && !line.html?.includes('class="avy"') && (!!picture || !!assets?.some(asset => asset.replace));
    if (replace && cursors?.length) {
      const end = eol(b.rope, line.o);
      replace = !cursors.some(c => c.pt >= line.o && c.pt <= end);
    }
    // A line with no source spans still owns one empty row when the assets are appended.
    const blank = !replace && !line.html ? `;padding-top:${lh}px` : '';
    line.html = (replace ? '' : line.html) + `<div class="inline-assets" style="width:${width}px${blank}">${html}</div>`;
    used += extra - Number(replace);
    found = true;
  }
  return found;
}
function appendVisibleSpan(row: EdVisibleSpan[], start: number, end: number, eol = false) {
  const prev = row.at(-1);
  if (prev && prev.end === start) { prev.end = end; prev.eol = eol; }
  else row.push({ start, end, eol });
}
/* Capture source spans only on request, from the layout that actually paints this window.
   A command can run before the queued redisplay (e.g. macro/typeahead), so draw synchronously. */
function visibleTextRows(w: EdWindow): EdVisibleSpan[][] {
  const f = E.frame;
  if (!f) return [];
  let rows: EdVisibleSpan[][] = [];
  const prev = w.onVisibleRows;
  w.onVisibleRows = drawn => { rows = drawn; prev?.(drawn); };
  try { renderFrame(f); } finally { w.onVisibleRows = prev; }
  return rows;
}
/* CSS, rather than a second wrapping algorithm, decides where a page glyph fits.
   Accept or skip whole runs when possible; bisect only spans crossing a row or clip edge. */
function pageTextRows(w: EdWindow, view: EcView, m: EcMetrics) {
  const rows: EdVisibleSpan[][] = [], clip = view.getBoundingClientRect(), scale = viewScale(view);
  const right = clip.left + view.clientWidth * scale, bottom = clip.top + view.clientHeight * scale;
  const range = view.ownerDocument.createRange();
  for (const line of view.children as HTMLCollectionOf<EcLineEl>) {
    const ls = line._o!;
    let baseline = -Infinity, row: EdVisibleSpan[];
    const add = (y: number, start: number, end: number, eol = false) => {
      if (Math.abs(baseline - y) > m.lh * scale / 2) { row = []; rows.push(row); baseline = y; }
      appendVisibleSpan(row, start, end, eol);
    };
    const rope = w.buffer.rope, lineNo = rope.lineOf(ls);
    const le = Math.min(lineNo <= rope.newlines() ? rope.lineStart(lineNo + 1) - 1 : rope.length, w.buffer.restriction?.e ?? rope.length);
    let gap: DOMRect | undefined;
    for (const el of line.children as HTMLCollectionOf<HTMLElement>) {
      const node = el.firstChild;
      if (el.dataset.o === undefined || el.matches('.eolsel,.scheme-result,.scheme-error,.fold-ellipsis,.inline-ghost,.ed-widget')) continue;
      const base = ls + Number(el.dataset.o);
      if (base === le) { gap = el.getBoundingClientRect(); continue; }
      if (!node || node.nodeType !== 3) continue;
      const n = Math.min((node as Text).length, el.dataset.len === undefined ? Infinity : Number(el.dataset.len));
      const scan = (a: number, z: number) => {
        range.setStart(node, a); range.setEnd(node, z);
        const r = range.getBoundingClientRect();
        if (!r.width || r.right <= clip.left || r.left >= right || r.bottom <= clip.top || r.top >= bottom) return;
        if (r.height <= m.lh * scale + 1 && r.left >= clip.left - 0.01 && r.right <= right + 0.01)
          add(r.top, base + a, base + z);
        else if (z - a > 1) { const mid = a + Math.floor((z - a) / 2); scan(a, mid); scan(mid, z); }
      };
      if (n) scan(0, n);
      if (base + n === le) { range.setStart(node, n); range.collapse(true); gap = range.getBoundingClientRect(); }
    }
    if (!gap && ls === le && !line.querySelector('.inline-assets')) {
      const box = line.getBoundingClientRect(), pad = parseFloat(view.ownerDocument.defaultView!.getComputedStyle(line).paddingLeft) || 0;
      gap = new DOMRect(box.left + pad * scale, box.top, 0, m.lh * scale);
    }
    if (gap && gap.height && gap.left >= clip.left && gap.left + m.ch * scale <= right + 0.01 && gap.top < bottom && gap.bottom > clip.top)
      add(gap.top, le, le, true);
  }
  return rows;
}
function renderWindow(f: EdFrame, w: EdWindow) {
  if (w.previewLayout) {
    const m = metrics(w);
    w.previewLayout(Math.floor(m.cw / m.ch));
  }
  const st = windowState(w), { b, selected, look, numbers, centered, nowrap, pt, opts } = st, view = w.view as EcView;
  const total = lineCountB(b);
  /* Style and class writes only when they change: each one dirties style and layout. */
  const gw = String(Math.max(2, String(total).length));
  if ((w as { _gw?: string })._gw !== gw) { view.style.setProperty('--gw', gw); (w as { _gw?: string })._gw = gw; }
  const vc = (numbers ? 'n' : '') + (nowrap ? 'w' : '') + (centered ? 'c' : '');
  if (w._vc !== vc) { view.classList.toggle('numbers', !!numbers); view.classList.toggle('nowrap', nowrap); view.classList.toggle('centered', centered); w._vc = vc; }
  if (w._selected !== selected) { w.el!.classList.toggle('selected', selected); w._selected = selected; }
  view.classList.toggle('diff-pane', !!globalThis.EdSideDiff?.active(w));
  if (view._buf !== b) { view.textContent = ''; view._buf = b; }
  const m = metrics(w), rows = Math.max(1, Math.floor(m.ch0 / m.lh));
  /* Line numbers here count shown lines (folds hide some); w.lastLine stays a real line number. */
  const ptLine = vLineNo(b, pt);
  const diff = globalThis.EdSideDiff?.viewport(w, rows);
  const ghost = st.active && !diff && !b.fileFormat?.binary && globalThis.EdInline?.ghost(w);
  const preview = ghost ? inlineGhostLine(ghost, opts.cursorClass || '') : undefined;
  if (preview || view._hasInlineGhost) view._hasInlineGhost = !!preview;
  let lines!: EcRendered;
  if (diff) {
    w.start = diff.from;
    w._wrapStart = undefined;
    const real = diff.count ? renderBuffer(b, { ...opts, unfolded: true, phantom: true, diffWords: diff.words, from: diff.from,
      count: diff.count, cache: w._lcache as Map<string, EcLineVal> | undefined }) as EcRendered : [];
    w._lcache = (real as EcRendered).cache;
    let i = 0, last = w.start;
    lines = diff.entries.map(({ gap, pos, tone, message }): EcDiffLine => {
      const l = gap ? null : real[i++];
      if (!l) return { o: pos, n: null, cl: false, pulse: false, html: message ? esc(message) : tone === 'diff-gap' ? '·' : ' ', tone };
      last = l.o; return { ...l, tone };
    });
    view._hasInlineAssets = false;
    view._hasWidgets = false;
    syncLines(view, lines);
    if (view.firstElementChild) (view.firstElementChild as HTMLElement).style.marginTop = '';
    w.lastLine = lineNoB(b, last);
    w.rows = windowRows(w);
  } else {
  const pictures = globalThis.EdDrawing?.active(b);
  if (selected && E.recenter) w._wrapStart = undefined;
  const inline = pictures || Ed.inlineImages?.active(f, b), recenter = inline && selected ? E.recenter : null;
  let startLine = scrollStart(w, b, ptLine, rows, selected), fits = false;
  const center = recenter && !E.recenter && recenter !== 'top' && recenter !== 'bottom';
  const gutter = numbers ? (Number(gw) + 2) * m.ch : 0;
  const centerCols = centered ? Number(host.page.getVar('center-cols')) || 100 : Infinity;
  const cols = Math.min(Math.floor((m.cw - gutter) / m.ch), centerCols);
  const imageWidth = Math.max(1, Math.floor(Math.min(m.cw - gutter, centered ? centerCols * m.ch : Infinity)));
  // Wrapped lines take more than one row: render, measure, and move the start down until point fits.
  // When no shown line can wrap, every line is one row of m.lh and the geometry is known without layout.
  for (let tries = 0; tries < 4; tries++) {
    w.start = vLineStart(b, startLine);
    lines = renderBuffer(b, { ...opts, widgetFrame: w.previewOnly ? undefined : f, from: w.start, count: rows + 1,
      excerptCols: cols,
      cache: w._lcache as Map<string, EcLineVal> | undefined }) as EcRendered;
    w._lcache = lines.cache;
    view._hasWidgets = lines.hasWidgets;
    view._hasInlineAssets = !!inline && addInlineAssets(f, b, lines, imageWidth, rows, m.lh, opts.cursors);
    syncLines(view, lines, preview);
    const anchor = w._wrapStart, first = view.firstElementChild as HTMLElement | null;
    if (first) {
      let skip = 0;
      if (!nowrap && anchor?.line === w.start && anchor.version === b.ver) {
        const row = Ed.display?.pageTextLayout(w, b, w.start, physicalContentEnd(b.rope, eol(b.rope, w.start)));
        try { skip = row?.rowAt(ptLine === startLine ? Math.min(pt, anchor.gap) : anchor.gap) ?? 0; }
        finally { row?.close(); }
      } else w._wrapStart = undefined;
      first.style.marginTop = skip ? `${-skip * m.lh}px` : '';
    }
    fits = !preview && !view._hasInlineAssets && !view._hasWidgets && fitsRows(lines.seg!, m, cols, nowrap);
    if (fits) {
      if (ptLine <= startLine || ptLine >= startLine + lines.length) break;
      const over = m.top + (ptLine - startLine + 1) * m.lh - (m.oh + 1);
      if (over <= 0) break;
      startLine += Math.max(1, Math.ceil(over / m.lh));
      continue;
    }
    const cur = view.querySelector('.cur');
    if (!cur) break;
    const vr = view.getBoundingClientRect(), cr = cur.getBoundingClientRect();
    const centerY = center && view._hasInlineAssets ? vr.top + (m.top + (Math.floor(rows / 2) + 1) * m.lh) * viewScale(view) : Infinity;
    const over = cr.bottom - Math.min(vr.bottom, centerY);
    if (over <= 1 || ptLine <= startLine) break;
    if (view._hasInlineAssets || view._hasWidgets) {
      // One tall preview can be taller than several source lines. Don't scroll past point
      // or discard more preceding lines than needed to bring the cursor into view.
      const top = view.firstElementChild!.getBoundingClientRect().top;
      for (const el of view.children) {
        if (startLine >= ptLine || el.getBoundingClientRect().top >= top + over) break;
        startLine++;
      }
    } else startLine += Math.max(1, Math.ceil(over / (cr.height || 21)));
  }
  let lastLine = startLine - 1;
  if (fits) {
    let k = 0; while (k < lines.length && m.top + k * m.lh < m.oh) k++;
    while (view.children.length > k) view.removeChild(view.lastChild!);
    lastLine += k;
  } else {
    /* Read every position first, then remove: a removal between reads would force a new layout. */
    const vb = view.getBoundingClientRect().bottom, kids = [...view.children], tops = kids.map(el => el.getBoundingClientRect().top);
    for (let i = 0; i < kids.length; i++) { if (tops[i] >= vb) view.removeChild(kids[i]); else lastLine++; }
  }
  if (pictures && view._hasInlineAssets) {
    const vr = view.getBoundingClientRect();
    for (const drawing of view.querySelectorAll<HTMLElement>('[data-ed-drawing]')) {
      const r = drawing.getBoundingClientRect(), line = drawing.closest<HTMLElement>('.ln');
      if (line && r.bottom > vr.top && r.top < vr.bottom && r.right > vr.left && r.left < vr.right)
        EdDrawing.visible(f, b, Number(line.dataset.o));
    }
  }
  const shown = Math.min(lastLine - startLine + 1, lines.length);
  w.lastLine = shown > 0 ? lineNoB(b, lines[shown - 1].o) : 0; w.rows = windowRows(w);
  }
  view._lines = lines;
  Ed.motion?.paint(f, w);
  if (w.onVisibleRows) w.onVisibleRows(pageTextRows(w, view, m));
  /* The modeline fields are set only when they change: a DOM write dirties the layout even when
     the text is the same. */
  const ml = modelineFields(w, st, ptLine), q = (c: string) => modelineElement(w, c);
  const tag = q('ml-tag');
  if (ml.tag) { putText(tag, ml.tag); if (tag._st !== ml.state) { tag.dataset.state = ml.state; tag._st = ml.state; } }
  if (tag._hid !== !ml.tag) { tag.hidden = !ml.tag; tag._hid = !ml.tag; }
  putText(q('ml-state'), ml.mark);
  putText(q('ml-name'), ml.name);
  putText(q('ml-pos'), ml.pos);
  putText(q('ml-mode'), ml.mode);
  putText(q('ml-extra'), ml.extra);
  putText(q('ml-sync'), ml.sync);
  renderJobActivity(w);
  putText(q('ml-cmd'), ml.cmd);
  return look;
}
function modelineElement(w: EdWindow, c: string) {
  const mq = (w._mq || (w._mq = {})) as Record<string, EcTextEl>;
  return mq[c] || (mq[c] = w.ml!.querySelector<EcTextEl>('.' + c)!);
}
function putText(el: EcTextEl, s: string) { if (el._t !== s) { el.textContent = drawn(s); el._t = s; } }
const jobMarks = new WeakMap<EdWindow, { layer: HTMLElement; marks: EcTextEl[] }>();
const paintedJobActivity = new WeakSet<EdWindow>();
function renderJobActivity(w: EdWindow) {
  const visuals = Ed.jobActivity;
  if (!visuals?.visible && !paintedJobActivity.has(w)) return;
  const f = FS() as EdFrame, activity = visuals?.visible ? visuals.forWindow(f, w) : undefined;
  if (activity && (activity.owner || activity.global || activity.cursor || activity.placeholders.length)) paintedJobActivity.add(w);
  else if (!paintedJobActivity.delete(w)) return;
  const owner = modelineElement(w, 'ml-job-owner'), global = modelineElement(w, 'ml-job-global');
  for (const [el, field, prefix] of [[owner, activity?.owner, ''], [global, activity?.global, `Jobs ${activity?.global?.count} `]] as const) {
    if (el.hidden !== !field) el.hidden = !field;
    if (field) { putText(el, prefix + field.text); if (el.title !== field.title) el.title = field.title; }
  }
  const pane = w.el!, view = w.view!, cursor = activity?.cursor;
  if (pane.dataset.jobCursor !== cursor?.kind) {
    if (cursor) pane.dataset.jobCursor = cursor.kind; else delete pane.dataset.jobCursor;
  }
  if (cursor) putStyle(pane, '--ed-job-cursor-mix', `${cursor.mix * 100}%`);

  let overlay = jobMarks.get(w);
  if (!activity?.placeholders.length) { if (overlay && !overlay.layer.hidden) overlay.layer.hidden = true; return; }
  const doc = view.ownerDocument;
  if (!overlay) {
    const layer = doc.createElement('div');
    layer.className = 'job-marks';
    layer.setAttribute('aria-hidden', 'true');
    pane.appendChild(layer);
    jobMarks.set(w, overlay = { layer, marks: [] });
  }
  const { layer, marks } = overlay, vr = view.getBoundingClientRect(), pr = pane.getBoundingClientRect(), scale = frameScale(f);
  const active = f === E.frame && w === f.sel && f.focused && !f.mini, b = w.buffer;
  if (layer.hidden) layer.hidden = false;
  putStyle(layer, 'left', `${(vr.left - pr.left) / scale}px`); putStyle(layer, 'top', `${(vr.top - pr.top) / scale}px`);
  putStyle(layer, 'width', `${view.clientWidth}px`); putStyle(layer, 'height', `${view.clientHeight}px`);
  putStyle(layer, 'font-size', doc.defaultView!.getComputedStyle(view).fontSize);
  let n = 0;
  for (const { pos, glyph } of activity.placeholders) {
    let rect = rectAt(w, pos, 1) || rectAt(w, pos, 0), left = rect?.left;
    if (!rect && bol(b.rope, pos) === pos) { // an empty line has no text range
      const line = view.querySelector<HTMLElement>(`.ln[data-o="${pos}"]`);
      const previous = !line && pos > 0 && pos === b.rope.length ? view.querySelector<HTMLElement>(`.ln[data-o="${bol(b.rope, pos - 1)}"]`) : null;
      const anchor = line || previous;
      if (anchor) {
        const box = anchor.getBoundingClientRect();
        rect = previous ? new DOMRect(box.x, box.bottom, box.width, metrics(w).lh * scale) : box;
        left = rect.left + scale * (parseFloat(doc.defaultView!.getComputedStyle(anchor).paddingLeft) || 0);
      }
    }
    if (!rect || left === undefined || left < vr.left || left >= vr.right || rect.top >= vr.bottom || rect.bottom <= vr.top) continue;
    let mark = marks[n];
    if (!mark) {
      marks[n] = mark = doc.createElement('span');
      mark.className = 'job-mark';
      layer.appendChild(mark);
    }
    n++;
    if (mark.hidden) mark.hidden = false;
    mark.classList.toggle('at-cursor', active && pos === b.pt);
    putText(mark, glyph);
    putStyle(mark, 'left', `${(left - vr.left) / scale}px`); putStyle(mark, 'top', `${(rect.top - vr.top) / scale}px`);
  }
  for (; n < marks.length; n++) if (!marks[n].hidden) marks[n].hidden = true;
}
function putStyle(el: HTMLElement, key: string, value: string) {
  if (el.style.getPropertyValue(key) !== value) el.style.setProperty(key, value);
}
/* The echo area is written only when its content changes, and a change can change its height,
   and with it the windows above. Its height is read at the start of the next render, before that
   render writes anything, and the windows' sizes are read again only when it moved: most changes
   (isearch, ex and minibuffer typing) keep it. The resize observer redraws in between. */
function setEcho(echo: EcEcho, s: string, html: boolean) {
  if (echo._e === s && echo._eh === html) return false;
  if (html) echo.innerHTML = s; else echo.textContent = drawn(s);
  echo._e = s; echo._eh = html; echo._dirty = true;
  return true;
}
function echoMoved(echo: EcEcho) {
  if (!echo._dirty) return;
  echo._dirty = false;
  const h = echo.offsetHeight;
  if (h !== echo._h) { echo._h = h; sizeChanged(); }
}
/* The minibuffer as data, for the page and display.ts: the candidate count ("3/41", "0", null without completion),
   the prompt, the flash, and the shown candidates (vertico-count of them around the selected one), each with its
   label, annotation, whether it is selected, and MARKS, the [from, to) spans of the label that the input's
   terms match. PAD is how many empty rows keep the list vertico-count tall when vertico-resize is #f. */
function miniView(): EdMiniView {
  const m = E.mini!, cands = m.completer ? miniCandidates() : [];
  const label = m.opts.label || (s => s);
  const annotate = m.opts.annotate || null;
  const N = Math.max(3, Math.min(20, Number(L.get('vertico-count')) || 12));
  if (m.index < m.scroll) m.scroll = Math.max(0, m.index);
  if (m.index >= m.scroll + N) m.scroll = m.index - N + 1;
  const { offsets, spans } = m.highlights ?? {};
  const items = cands.slice(m.scroll, m.scroll + N).map((c, i) => {
    const row = i + m.scroll, marks: FuzzySpan[] = [];
    if (offsets && spans) for (let j = offsets[row]; j < offsets[row + 1]; j += 2) marks.push([spans[j], spans[j + 1]]);
    return { label: String(label(c)), ann: annotate ? String(annotate(c) || '') : '', sel: row === m.index, marks };
  });
  const pad = items.length && !truthy(L.get('vertico-resize')) ? Math.max(0, N - items.length) : 0;
  return { count: m.completer ? (cands.length ? (m.index + 1) + '/' + cands.length : '0') : null, prompt: m.prompt, flash: (m.status ?? '') + E.miniFlash, items, pad };
}
/* The echo area outside the minibuffer, for the page and display.ts: TEXT (a message, the isearch line, a key
   prompt, else Evil's state line), or WHICH when a prefix key is pending and its bindings are shown instead. */
function echoView(look: EdLook) {
  let text = E.echo || (E.depth === 0 ? look.stateEcho || '' : '');
  const prompting = E.prompt !== null && E.prompt !== undefined;
  if (E.isearch) { const s = E.isearch; text = `${s.failing ? 'Failing ' : ''}${s.wrapped ? 'Wrapped ' : ''}I-search${s.dir < 0 ? ' backward' : ''}: ${s.str}`; }
  else if (prompting) text = E.prompt!;
  return { text: String(text), which: !!look.prefixHelp && !E.isearch && !prompting };
}
/* Redisplay: every frame with page parts is drawn; a frame that is not selected is drawn only when
   what it shows changed since its last drawing. The selected frame is drawn last: the overlay hooks run
   for every frame drawn (with that frame current), and the ones that place the popups (corfu, snipe) on
   E.frame then leave them placed for the selected frame. */
function render() {
  // The key loop or a callback may draw before the queued frame. Consume only requests
  // already made: hooks can request another draw while painting this one.
  pendingRender = undefined;
  Ed.jobActivity?.refresh(true);
  const sel = E.frame, drawable = (f: EdFrame) => (f.root || f.backend) && f.wroot && f.sel;
  for (const f of E.frames) if (f !== sel && drawable(f)) renderFrame(f);
  if (sel && drawable(sel)) renderFrame(sel);
}
/* A cosmetic tick does not run browser line layout (including its overscan rows). The model
   backends use their usual differential drawing to repaint the changed segments. */
function renderJobFrames() {
  Ed.jobActivity?.refresh(true);
  for (const f of E.frames) {
    if (!f.wroot || !f.sel) continue;
    if (f.backend) renderFrame(f);
    else if (f.root) withFrame(f, () => {
      Ed.motion?.begin(f);
      for (const w of leaves(displayRoot(f))) if (w.ml) { renderJobActivity(w); Ed.motion?.paint(f, w); }
      Ed.motion?.end();
    });
  }
}
function frameKey(f: EdFrame) {
  let k = (f.mini ? 'm' : '') + f.echo + '|' + f.miniFlash + '|' + E.metricsGen + '|' + E.sizeGen + '|' + (hooks.statusKey ? hooks.statusKey() : '') + (f.backend ? '|' + f.focused + ':' + f.theme + ':' + JSON.stringify(f.backend.size()) : '');
  k += JSON.stringify(Ed.tabs.items(f).map(({ label, selected, modified }) => [label, selected, modified]));
  const windows = leaves(f.wroot);
  if (f.preview) windows.push(f.preview);
  const cursorApi = globalThis.EdCursors;
  for (const w of windows) {
    const b = w.buffer;
    // A visible occurrence's source faces or lexer can change without changing the layout revision.
    if (b.excerptList) return null;
    k += `|${w.id}:${b.id}:${b.ver}:${b.modified}:${b.readOnly}:${w.pt}:${w.start}:${b.presence ? b.presence.length + ':' + (b._presTick || 0) : ''}`;
    if (b._foldVer) k += ':f' + b._foldVer;
    if (b.textFaceTick) k += ':t' + b.textFaceTick;
    k += ':h' + headerLine(w);
    const primary = cursorApi?.primaryRegion(w), cursors = cursorApi?.overlays(w);
    if (primary === null) k += ':p';
    else if (primary) k += `:p${primary.pt},${primary.mark},${primary.markActive},${primary.visual}`;
    if (cursors) for (const c of cursors) k += `:c${c.pt},${c.mark},${c.markActive},${c.visual}`;
  }
  k += '|j' + (Ed.jobActivity?.revision ?? 0) + '|m' + (Ed.motion?.revision(f) ?? 0);
  return k;
}
function renderFrame(f: EdFrame) {
  if (f !== E.frame) { const k = frameKey(f); if (k !== null && k === f._rkey) return; f._rkey = k; }
  else f._rkey = null; // A frame drawn while selected must redraw once when it loses selection.
  /* A model frame (no page) is laid out and drawn by display.ts, which sets hooks.renderModel. */
  const drawings = globalThis.EdDrawing;
  drawings?.begin(f);
  Ed.motion?.begin(f);
  try {
    if (f.backend) { if (hooks.renderModel) withFrame(f, () => hooks.renderModel!(f)); }
    else withFrame(f, () => renderOne(f));
  } finally { drawings?.end(f); Ed.motion?.end(); }
}
function renderOne(f: EdFrame) {
  if (Ed.tabs.dom(f)) sizeChanged();
  const view = displayRoot(f)!;
  ensureWindowDom(view);
  const echo = $('echo') as EcEcho;
  echoMoved(echo);
  if (E.sel && globalThis.EdSideDiff?.active(E.sel)) {
    const st = windowState(E.sel);
    globalThis.EdSideDiff.prepare(E.sel, st.pt, windowRows(E.sel));
  }
  let look: EdLook = {};
  for (const w of leaves(view)) { const l = renderWindow(f, w); if (w === E.sel) look = l; }
  const touch = f.root!.hasAttribute('data-touch');
  const buttons = (choices: readonly (readonly [string, string])[]) => `<span class="ed-prompt-actions">${choices.map(([key, label]) =>
    `<button type="button" data-prompt-key="${esc(key)}">${esc(label)}</button>`).join('')}</span>`;
  if (E.mini) {
    const v = miniView();
    const hl = (it: EdMiniView['items'][number]) => { let out = '', k = 0; for (const [a, z] of it.marks) { out += esc(it.label.slice(k, a)) + '<b>' + esc(it.label.slice(a, z)) + '</b>'; k = z; } return out + esc(it.label.slice(k)); };
    const tag = touch ? 'button' : 'div';
    const first = E.mini.scroll;
    let rows = v.items.map((it, i) => `<${tag} class="cand${it.sel ? ' sel' : ''}"${touch ? ` type="button" data-pick="${first + i}"` : ''}><span class="cl">${hl(it)}</span>${it.ann ? `<span class="ca">${esc(it.ann)}</span>` : ''}</${tag}>`).join('');
    rows += '<div class="cand"> </div>'.repeat(v.pad);
    const count = v.count !== null ? `<span class="cc">${v.count}</span>` : '';
    const changed = setEcho(echo, `<div class="miniline">${count}<span class="prompt">${esc(v.prompt)}</span><span class="mb">${renderBuffer(E.minibuf, { active: E.focused, lines: false, cursorClass: 'bar' })}</span>` +
      (v.flash ? `<span class="flash">${esc(v.flash)}</span>` : '') + `</div>` +
      (host.asyncFiles && (f.kind === 'console' || f.legacy) ? buttons([['RET', 'OK'], ['C-g', 'Cancel']]) : '') +
      (rows ? `<div class="cands">${rows}</div>` : ''), true);
    echo.classList.add('active');
    if (touch && changed) {
      const selected = echo.querySelector<HTMLElement>('.cand.sel');
      if (selected) {
        const list = selected.parentElement!;
        list.scrollTop = selected.offsetTop + selected.offsetHeight - list.clientHeight;
      }
    }
  } else {
    echo.classList.remove('active');
    const v = echoView(look);
    if (v.which) {
      const entries = touch
        ? look.prefixWait ? '' : (look.prefixItems as [string, string][]).map(([k, d]) => `<button type="button" class="wk" data-which-key="${esc(k)}"><kbd>${esc(k)}</kbd>${esc(d)}</button>`).join('')
        : look.prefixHelp;
      if (setEcho(echo, `<span class="wkp">${esc(look.showcmd || '')}-</span>${entries}`, true) && touch) echo.scrollTop = 0;
    }
    else if (charChoices.has(f)) setEcho(echo, esc(v.text) + buttons(charChoices.get(f)!), true);
    else setEcho(echo, v.text, false);
  }
  f.root!.classList.toggle('unfocused', !f.focused);
  /* Display overlays (block-ref text, the popups) for this frame: F is current (withFrame) for the duration. */
  if (hooks.renderOverlay) hooks.renderOverlay(f);
  if (hooks.renderPresence) hooks.renderPresence(f);
}
/* The client rect of LEN characters at buffer position P in window W, from the drawn lines (null when
   the line is not drawn). Overlays (snipe, presence) place themselves with it. */
function rectAt(w: EdWindow, p: number, len: number) {
  const view = w.view as EcView | null;
  if (!view?.isConnected) return null;
  const t = w.buffer.rope, ls = bol(t, p);
  if (len === 0 && view._hasInlineGhost && p === w.buffer.pt) {
    const cursor = view.querySelector('.inline-ghost .cur');
    if (cursor) { const r = cursor.getBoundingClientRect(); return new DOMRect(r.left, r.top, 0, r.height); }
  }
  const ln = view.querySelector(`.ln[data-o="${ls}"]`);
  if (!ln) return null;
  const end = ln.lastElementChild, assets = end?.classList.contains('inline-assets') ? end : null;
  let off = p - ls, startNode: Node | null = null, startOff = 0;
  const doc = ln.ownerDocument, walker = doc.createTreeWalker(ln, 4 /* NodeFilter.SHOW_TEXT */);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (assets?.contains(node)) break;
    if (view._hasWidgets && node.parentElement?.closest('.ed-widget')) continue;
    const n = node.nodeValue!.length;
    if (!startNode) { if (off < n || (off === n && len === 0)) { startNode = node; startOff = off; off += len; } else { off -= n; continue; } }
    if (startNode && off <= n) { const r = doc.createRange(); r.setStart(startNode, startOff); r.setEnd(node, off); const rs = r.getClientRects(); return rs.length ? rs[0] : r.getBoundingClientRect(); }
    if (startNode) off -= n;
  }
  return null;
}

/* ---------- pointer: map a screen point to a buffer position ---------- */
function windowAt(x: number, y: number) {
  const f = FS() as Partial<EdFrame>; if (!f.root) return null;
  const el = f.root.ownerDocument.elementFromPoint(x, y);
  const we = el && el.closest ? el.closest('.win') : null;
  return we ? windowList().find(w => w.el === we) || null : null;
}
function posFromPoint(x: number, y: number, w?: EdWindow | null, pointGlyph?: boolean) {
  w = w || windowAt(x, y) || E.sel;
  if (!w || !w.view) return null;
  let node: Node, off: number;
  const doc = (FS() as EdFrame).root!.ownerDocument;
  const view = w.view as EcView, t = w.buffer.rope;
  const hit = view._hasInlineGhost || view._hasInlineAssets || view._hasWidgets || pointGlyph ? doc.elementFromPoint(x, y) : null;
  if (view._hasWidgets) {
    const widget = hit?.closest<HTMLElement>('.ed-widget');
    if (widget && view.contains(widget)) return posOfEl(widget, 0, t);
  }
  if (view._hasInlineGhost) {
    const ghost = hit?.closest<HTMLElement>('.inline-ghost');
    if (ghost && view.contains(ghost)) return posOfEl(ghost, 0, t);
  }
  if (view._hasInlineAssets) {
    const line = hit?.closest('.inline-assets')?.parentElement;
    if (line?.parentElement === view) return Number(line.dataset.o);
  }
  if (pointGlyph) {
    const cursor = hit?.closest<HTMLElement>('.cur, .cursor-secondary');
    if (cursor && view.contains(cursor)) return posOfEl(cursor, 0, t);
  }
  if (doc.caretPositionFromPoint) { const r = doc.caretPositionFromPoint(x, y); if (!r) return null; node = r.offsetNode; off = r.offset; }
  else if (doc.caretRangeFromPoint) { const r = doc.caretRangeFromPoint(x, y); if (!r) return null; node = r.startContainer; off = r.startOffset; }
  else return null;
  if (node === view) {
    for (const ln of view.querySelectorAll<EcLineEl>('.ln')) { const r = ln.getBoundingClientRect(); if (y >= r.top && y < r.bottom) return ln._end ?? eol(t, +ln.dataset.o!); }
    return t.length;
  }
  const el = (node.nodeType === 3 ? node.parentElement : node) as HTMLElement;
  if (!view.contains(el)) return null;
  const filler = el.closest<HTMLElement>('.ln.diff-gap');
  if (filler && !filler.querySelector('[data-o]')) return +filler.dataset.o!;
  if (el.classList.contains('ln')) {
    const ls = +el.dataset.o!;
    if (off >= el.childNodes.length) return (el as EcLineEl)._end ?? eol(t, ls);
    return posOfEl(el.childNodes[off] as HTMLElement, 0, t) ?? ls;
  }
  return posOfEl(el.closest<HTMLElement>('[data-o]'), node.nodeType === 3 ? off : 0, t);
}
function posOfEl(el: HTMLElement | null, off: number, t: EdText) {
  if (!el || !el.dataset) return null;
  if (el.classList.contains('ln')) return off ? (el as EcLineEl)._end ?? eol(t, +el.dataset.o!) : +el.dataset.o!;
  const line = el.closest<HTMLElement>('.ln'), base = (line ? +line.dataset.o! : 0) + (+el.dataset.o!);
  if (el.dataset.len !== undefined) return base + Math.min(off, +el.dataset.len);
  if (el.classList.contains('eolsel')) return base;
  return Math.min(base + off, t.length);
}

/* The lexer's source, for the worker pool (pool.ts) to lex big buffers off the main thread. */
const LEX_SOURCE = `const C = ${JSON.stringify(C)};
const KEYWORDS_OF = Object.create(null), DEFINERS_OF = Object.create(null), KW = ${JSON.stringify(LISP_KEYWORDS)}, DEF = ${JSON.stringify(LISP_DEFINERS)};
for (const d in KW) { KEYWORDS_OF[d] = new Set(KW[d]); DEFINERS_OF[d] = new Set(DEF[d]); }
const isWS = ${isWS}; const isDelim = ${isDelim}; const inStr = ${inStr}; const openAt = ${openAt}; const blankAt = ${blankAt};
${lex}
${markDocstrings}
${forwardSexp}
${parenDepths}`;
globalThis.Ed = {
  clampPoint, restrictBuffer, bufferHandle, frameContext: FS, withCommandFrame,
  trackBufferRow: (b, win, start, end) => (b as Buffer).trackRow(win, start, end),
  isolateYanks, yankState,
  E, hooks, host, Frame, FrameState, makeFrame, frameLive, selectFrame, deleteFrame, onFrameEvent, frameEvent, frameScale, withFrame, allWindows, allMinibufs, renderFrame, rectAt, drawn, scheduleRender, FRAME_CSS,
  onSelectedBufferChange, notifySelectedBufferChange,
  scheduleJobRender,
  Marker, shiftMarkers, editText, applyOps, applyWorkspaceOps, checkedVisitInstallation, applyLineDiff, diffLines: globalThis.Rope.diffLines, withOrigin, asAgent, asAgentG, agentEnv, runHookSafely, removeHookEverywhere,
  checkSequencedOps, installSequencedOps, notifySequencedOps,
  applyCheckedExcerptOps, checkDocumentRange, joinDocumentOps,
  applyCursorEdits,
  applyBufferEdits,
  checkHookLeft,
  validTextFace, getTextProperty, setTextProperty, shiftTextSpans, hadProperties, hadSameProperties, giveBackProperties,
  planHitsReadOnlyText,
  setBufferFolds, getBufferFolds, revealFold,
  applyBackgroundEdit, applyBackgroundEdits, undoTogether,
  resetLocalText, installDiskFile, takeDiskText, revertDiskFile, fileNotice,
  localized, localize, makeLocal, setLocal, killLocal, localValue, defaultValue, setDefault, minorModes, minorOn, modeParents, modeChain, lighters, LEX_SOURCE, Store, Buffer, Keymap, PREFIX, C, SENTINEL, getBuffer, getBufferCreate, toBuffer, setWindowBuffer, buryBuffer, otherBuffer, checkRO, checkWritableText, UNDO_INSIDE,
  bufferLive, bufferAtFile, registerBuffer, unregisterBuffer, resetBuffers,
  setFileVisitIdentity: (b, identity) => (b as Buffer).setFileVisitIdentity(identity),
  fileVisitConflict, uncheckedFileVisitGeneration: () => uncheckedVisitGeneration, uncheckedFileVisits: () => uncheckedVisits,
  physicalContentEnd, textChanges, changedRows,
  makeFenceExcerpt, releaseExcerpt, releaseBufferReferences, excerptBounds, excerptPoint, excerptSourcePoint, fenceBodyContainsPoint, syncExcerpt, checkExcerptSave,
  makeExcerptList, makeTanglePreview, tangleOrigin, excerptSourceToken,
  listOccurrence, captureListTarget, captureListWindow, focusListSide, applyCheckedListOps, checkListSave,
  openListCursorDraft,
  listLanguageDisplay, planListFenceOps, readListLanguage, resolveListLineRange, failedTextWrite,
  captureFenceTarget, afterTextPublication, afterMappedEdit, invalidateInputTarget,
  isBufferEditTarget: (v): v is EdBufferEditTarget => v instanceof BufferEditTarget,
  captureBufferEditTarget, beginBufferEditPlan, dispatchTypedHandler, typedEditSource, inBufferEditPlan, requireLocalReplay, checkSaveContext,
  observeFence, inputGeneration: () => selectionGeneration, takeFreshKey,
  inlineSource, displayedColumn, pointAtDisplayedColumn,
  insertText, deleteText, replaceText, spanOf, changedSince, installLex, metrics, bol, eol, lineNo, column, posAtColumn, lastLineStart, lineStartOf, lex, lexOf, codeLexOf, markDocstrings,
  forwardSexp, backwardSexp, upList, matchParen, stringAt, inStringAt, inCommentAt, escapingAt, upListForward, downList, backwardDownList,
  scanSyntax,
  nextListStart, prevListEnd, defunBefore, defunAfter, balancedLisp, balanceSpan, keepsBalance, indentLine, lispIndentFor, lispIndentEdits, isLisp, lispDialect, lispDefiners: LISP_DEFINERS, schemeIndent: SCHEME_INDENT, modeFor, MODE_NAMES,
  normKey, kbd, defineKey, lookupIn, lookupKey, lookupWith, activeMaps, whereIs, keyName, keyChar, selfInsertable, message, ding,
  appendMessages,
  reportError, userErrorInFrame, errorText, quietQuit, QUIET, feedKey, confirmationToken, feedClipboardCommand, unreadKeys, flushReplay, finishInsertionUndo, nextKey, startKeyRead, askKeys, keyTurn, allowKeyTurns, keyTurnSlice, endKeyTurn, readMini, exitMini, abortMini, completeMini, historyMove,
  replayMacro, captureKeyOrigin, withKeyOrigin, wakeInput: wakeUp,
  miniCandidates, refreshMini, miniMove, miniInsert, histories, historyFor, prescient, annotateCommand, annotateFunction, annotateVariable, annotateBuffer, annotateFile, readKeySeq, readChar, commandNames, functionNames, variableNames, bufferNames, isCommand, prefixNumeric, specArgs,
  specCodes, callInteractively, callWithEditorIO, firstChange, undoPoint, undoStep, redoStep, clearUndo, clearEditLog, recordUndo, flushPendingUndo, snap, markSaved, captureSaveRevision, atSavedRevision, invalidateSaved, runCommand, dispatch, commandLoop, executeKeys, searchPaint, searchPreviewPaint, render, renderBuffer,
  runSelectedCommand, runInlineCommand,
  discardWindowState, notifyLayoutChange, viewStart, restoreViewStart,
  visibleTextRows, appendVisibleSpan,
  posFromPoint, windowAt, lineHeight, nextReplayedKey, whenIdle, frameRender, windowState, scrollStart, headerLine, modelineFields, miniView, echoView, percent, foldsOf, publishClosedFolds, onScroll, scrollWindow, lineIndex, lineNoB, lineStartB, lineCountB, foldAt, vLineNo, vLineStart, vLineCount, windowRows, ensureWindowDom, Window, Split, windowList, quitLeavesWindow, selectWindow, splitWindow, openBottomWindow, closeBottomWindow, exchangeWindows, moveWindowToEdge, deleteWindow, deleteOtherWindows, winConfig, saveWinConfig, windowFor, popToBuffer, leaves, get queueLength() { return queue.length; },
  setWindowPreview, displayRoot, requireWindow, runCallback, deferCommand, runTimer, get timerActive() { return timerActive; }, get inCommand() { return E.cmdSeq === commandStep; },
  onForegroundQuit, takeQueuedQuit, yieldCommand, takeCommandInterrupt,
} satisfies Partial<EdApi> as unknown as EdApi;
})();
