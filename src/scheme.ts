/* Edwin Scheme — the extension language of the editor.
   A Lisp-1 with lexical scope and closures, proper tail calls, parameters for dynamic
   binding, hygienic define-syntax/syntax-rules, procedural define-macro, escape continuations, dynamic-wind, guard,
   records, vectors, hash tables and chars. Expressions are compiled once into JS closures
   with lexical addressing, then run.
   Numbers are JS doubles; an exact integer result outside ±2^53 becomes a BigInt (and comes back
   to a double when it fits again). Textual ports (R7RS), first-class environments, source
   locations on every pair read, a condition-type hierarchy with handlers that run before
   unwinding (R7RS with-exception-handler), restarts, and a shadow stack of active procedure
   calls for backtraces. Everything lives inside schemeModule so a worker can be built from
   its source (pool.ts). */
(function () {
/* The core's condition and raise types, named apart from the classes below that implement them. */
type SchCoreError = SchemeError;
function schemeModule(g: typeof globalThis) {
'use strict';
/* Read once at load: false compiles the shadow stack out (scheme-bench.mts measures its cost). */
const SHADOW = g.SCHEME_SHADOW_STACK !== false;
/* Generator mode (R4.38): set at load with g.SCHEME_MODE = 'gen', or later with Scheme.setMode. */
let GEN = g.SCHEME_MODE === 'gen';
const primitiveSources = g.SCHEME_PRIMITIVE_SOURCES === true;
/* Types (erased). A runtime frame is an array whose slot 0 is the parent frame; a compiled node maps a frame
   to the value (in tail position, possibly a TailCall). In generator mode a node is direct (flagged d) or a
   generator function of the frame. */
type SchFrame = SchemeValue[];
type SchNode = (env: SchFrame | null) => SchemeValue;
interface SchDNode { (env: SchFrame | null): SchemeValue; d: true; gbox?: Box; box?: undefined; vname?: undefined }
interface SchYNode { (env: SchFrame | null): SchemeGen; d?: undefined; box?: Box; vname?: string; gbox?: undefined }
type SchGNode = SchDNode | SchYNode;
type SchId = Sym | Alias;
type SchRepeats = Map<SchemeValue, SchId[]>;
type SchRule = [pattern: SchemeValue, template: SchemeValue, repeats?: SchRepeats];
interface SchRulesMacro { kind: 'rules'; marker?: SchId; literals: Set<SchemeValue>; rules: SchRule[]; scope: Scope | null; src?: SchemeValue; loc?: SchemePlainLoc }
interface SchProcMacro { kind: 'proc'; proc: SchemeValue; src?: SchemeValue; loc?: SchemePlainLoc }
type SchMacro = SchRulesMacro | SchProcMacro;
type SchLookup = { macro: SchMacro; at: Scope } | { macro?: undefined; depth: number; index: number; at: Scope };
type SchJsHandler = (c: SchemeValue, continuable: boolean) => SchemeValue;
type SchHandler = { h: SchJsHandler; js: true; next: SchHandler | null } | { h: SchemeValue; js: false; next: SchHandler | null };
interface SchRestartLink { r: Restart; next: SchRestartLink | null }
interface SchSnapshot { raw: unknown[]; site: SrcLoc | null; proc: SchemeValue }
interface SchScan { scopes: Set<Scope>; refs: [SchemeValue, SchLookup | null][]; macros: [SchemeValue, SchLookup | null][] }
class SchEllipsis { items: (SchemeValue | SchEllipsis)[] = []; }
type SchBindings = Map<SchId, SchemeValue | SchEllipsis>;
/* An entry of a backtrace. */
interface SchFrameInfo { proc: SchemeValue; frame: SchFrame | null; loc: SchemePlainLoc | null; scope?: Scope | null }
/* A compound procedure (makeLambda); gbody in generator mode. */
interface SchClosure {
  (args: SchemeValue[]): SchemeValue;
  procName: string | null; doc: string | null; arity: number; rest: boolean; optional: number; params: SchemeValue;
  src: SchemeValue; scope: Scope; env: SchFrame | null; loc: SrcLoc | null; gbody?: SchGNode;
}
interface SchHooks {
  isQuit: ((e: unknown) => boolean) | null;
  output: ((s: string) => void) | null;
  errorOutput: ((s: string) => void) | null;
  readFile: ((path: string) => string | null | undefined | false) | null;
  modules: EdHostModules | null;
  restartArgs: ((r: Restart) => SchemeValue[] | null) | null;
  threadSwitch: ((from: SchemeThreadState, to: SchemeThreadState) => void) | null;
  debugG: ((r: SchemeError | Raise, continuable: boolean) => SchemeGen<{ value: SchemeValue } | undefined>) | null;
}

/* ---------- data ---------- */
interface Sym extends SchemeSym {}
class Sym {
  static #symbols = new WeakSet<object>();
  static has(x: object) { return Sym.#symbols.has(x); }
  constructor(name: string) { this.name = name; Sym.#symbols.add(this); }
  toString() { return this.name; }
}
interface Alias { sym: SchId; scope: Scope | null; id: number; name: string; binding: SchLookup | null; top?: Box | SchMacro }
class Alias {
  constructor(sym: SchId, scope: Scope | null, id: number) {
    this.sym = sym; this.scope = scope; this.id = id; this.name = sym.name;
    this.binding = lookup(scope, sym);
  }
}
interface Pair extends SchemePair {}
class Pair { #pair() {} static has(x: object) { return #pair in x; } constructor(car: SchemeValue, cdr: SchemeValue) { this.car = car; this.cdr = cdr; } }
interface Char extends SchemeChar {}
class Char { #char() {} static has(x: object) { return #char in x; } constructor(code: number) { this.code = code; } }
class Nil { toString() { return '()'; } }
class Unspecified { toString() { return '#<unspecified>'; } }
class Eof { toString() { return '#<eof>'; } }
interface Values extends SchemeValues {}
class Values { constructor(vals: SchemeValue[]) { this.vals = vals; } }
interface Param extends SchemeParam {}
class Param {
  constructor(value: SchemeValue, converter?: SchemeValue | null, name?: string | null) { this.value = value; this.converter = converter || null; this.name = name || null; }
}
interface Record extends SchemeRecord {}
class Record { constructor(type: SchemeRecordType, fields: SchemeValue[]) { this.type = type; this.fields = fields; } }
interface RecordType extends SchemeRecordType {}
class RecordType { constructor(name: string, fieldNames: string[]) { this.name = name; this.fieldNames = fieldNames; this.printer = null; } }
interface Box extends SchemeBox {}
class Box {
  #box() {}
  static has(x: unknown): x is Box { return typeof x === 'object' && x !== null && #box in x; }
  constructor(name: string, value: SchemeValue) { this.name = name; this.value = value; }
}
/* LOC: where the tail call is (by default the call site in progress), for the shadow stack. */
interface TailCall { f: SchemeValue; args: SchemeValue[]; loc: SrcLoc | null }
class TailCall { constructor(f: SchemeValue, args: SchemeValue[], loc?: SrcLoc | null) { this.f = f; this.args = args; this.loc = loc === undefined ? site : loc; } }
// Only inspect known allocations. Even getOwnPropertyDescriptor can run a trap on a foreign Proxy.
const debugVectors = new WeakSet<SchemeValue[]>(), debugNames = new WeakMap<Function, string>();
const aproposProcedures = new WeakSet<Function>();
const trackAproposProcedure = (proc: SchemeProcedure) => { aproposProcedures.add(proc); };
// For foreign or undocumented procedures keep only fields explicitly attached by Edwin.
const aproposCommands = new WeakMap<Function, boolean>(), aproposDocs = new WeakMap<Function, string>();
function aproposProcField(f: Function, key: string): unknown {
  if (aproposProcedures.has(f)) return Object.getOwnPropertyDescriptor(f, key)?.value;
  return key === 'doc' ? aproposDocs.get(f) : aproposCommands.get(f) || undefined;
}
function setInteractive(f: SchemeProcedure, spec: SchemeValue) {
  f.interactive = spec;
  if (!aproposProcedures.has(f)) aproposCommands.set(f, spec !== undefined);
}
function documentProcedure(f: SchemeProcedure, doc: string) {
  f.doc = doc;
  if (!aproposProcedures.has(f)) aproposDocs.set(f, doc);
}
function allocatedVector(xs: SchemeValue[]) { debugVectors.add(xs); return xs; }
function debugVector(x: unknown): x is SchemeValue[] { return debugVectors.has(x as SchemeValue[]); }
const opaque = Object.freeze(Object.create(null));
function dataSlot(x: object, key: PropertyKey): SchemeValue {
  const d = Object.getOwnPropertyDescriptor(x, key);
  return d && 'value' in d ? d.value : opaque;
}
const inspectorGetters = new WeakMap<object, () => SchemeValue>();
function inspectorSlot(x: object, key: PropertyKey): SchemeValue {
  const d = Object.getOwnPropertyDescriptor(x, key);
  if (!d || 'value' in d || !d.get) return d && 'value' in d ? d.value : opaque;
  const token = Object.freeze(Object.create(null)), get = d.get;
  inspectorGetters.set(token, () => Reflect.apply(get, x, []));
  return token;
}
const inspectorGetter = (x: SchemeValue) => inspectorGetters.get(x as object);
// Only Scheme constructors register records. An embedder can construct a Record
// with a proxy for its field array; its parts must not be used by a preview.
const debugRecordTypes = new WeakMap<SchemeRecordType, string[]>();
const debugRecords = new WeakMap<object, { labels: string[]; fields: SchemeValue[]; name: string }>();
const debugRecordName = (x: SchemeValue) => debugRecords.get(x as object)?.name;
function schemeRecord(type: RecordType, fields: SchemeValue[]) {
  const record = new Record(type, fields), name = dataSlot(type, 'name');
  debugRecords.set(record, { labels: debugRecordTypes.get(type)!, fields, name: typeof name === 'string' ? name : '' });
  return record;
}
function debugProcName(x: unknown): string {
  if (typeof x !== 'function') return 'anonymous';
  return debugNames.get(x)?.slice(0, 128) || 'anonymous';
}
/* Plain cooperative code can gain a stepper while a nested call is stopped. Preserve the
   tail site's lexical environment on the transfer, without keeping the frame after it. */
class LiveTailCall {
  declare f: SchemeValue;
  declare args: SchemeValue[];
  declare loc: SrcLoc;
  declare scope: Scope | null;
  declare frame: SchFrame | null;
  constructor(f: SchemeValue, args: SchemeValue[], loc: SrcLoc, scope: Scope | null, frame: SchFrame | null) {
    this.f = f; this.args = args; this.loc = loc; this.scope = scope; this.frame = frame;
  }
}
/* A first-class environment: a compile-time scope and the runtime frame that matches it.
   The global environment has neither. */
interface Environment { scope: Scope | null; frame: SchFrame | null }
class Environment {
  constructor(scope: Scope | null, frame: SchFrame | null) { this.scope = scope; this.frame = frame; }
  /* The names to evaluate in, with those defined in this very environment. */
  view() { return this.scope && frameView(this.scope, this.frame); }
}
const GLOBAL_ENV = new Environment(null, null);
/* A textual port. Output ports send text to SINK (a function) or collect it in CHUNKS; input
   ports read TEXT from POS. */
interface Port {
  name: string | null; input: boolean; output: boolean; open: boolean; sink: ((s: string) => void) | null;
  chunks: string[] | null; text: string; pos: number; file: string | null; last: number;
}
class Port {
  foldCase = false;
  constructor(name: string | null | undefined, input: boolean, output: boolean) { this.name = name || null; this.input = input; this.output = output; this.open = true; this.sink = null; this.chunks = null; this.text = ''; this.pos = 0; this.file = null; this.last = 10; }
  put(s: string) {
    if (!this.open) throw new SchemeError('wrong-type-argument', 'Port is closed: ' + write(this), [this]);
    if (!s) return;
    if (this.sink) this.sink(s); else this.chunks!.push(s);
    this.last = s.charCodeAt(s.length - 1);
  }
  string() { const s = this.chunks!.join(''); this.chunks = s ? [s] : []; return s; }
}
function makeOutputPort(fn: (s: string) => void, name?: string) { const p = new Port(name || 'output', false, true); p.sink = fn; return p; }
function makeStringOutputPort() { const p = new Port('string', false, true); p.chunks = []; return p; }
function makeStringInputPort(text: string, name?: string) { const p = new Port(name || 'string', true, false); p.text = text; return p; }
/* A restart: NAME (a symbol or #f), REPORT (string or procedure of a port), INTERACTIVE (a procedure
   returning the argument list, or #f) and FN, called with the arguments after unwinding to the
   point that established it (TAG). JS is true when FN is a JS function. */
interface Restart {
  name: Sym | false; report: SchemeValue | ((r: Restart) => string); interactive: SchemeValue | ((r: Restart) => SchemeValue[]);
  fn: SchemeValue | ((...args: SchemeValue[]) => SchemeValue); tag: object; js: boolean;
}
class Restart { constructor(name: SchemeValue, report: SchemeValue | ((r: Restart) => string), interactive: SchemeValue | ((r: Restart) => SchemeValue[]), fn: SchemeValue | ((...args: SchemeValue[]) => SchemeValue), tag: object, js: boolean) { this.name = (name || false) as Sym | false; this.report = report || false; this.interactive = interactive || false; this.fn = fn; this.tag = tag; this.js = !!js; } }
/* Unwinding to a guard or a restart: not an Error, so nothing but its target catches it. */
interface Unwind { tag: object; a: SchemeValue; b: SchemeValue[] }
class Unwind {
  #unwind() {}
  static has(x: unknown) { return isObjKey(x) && #unwind in x; }
  declare readonly commandQuit?: true;
  constructor(tag: object, a: SchemeValue, b: SchemeValue[]) {
    this.tag = tag; this.a = a; this.b = b;
    if (TS.handlingCommandQuit) this.commandQuit = true;
  }
}
/* A condition type: conditions are SchemeErrors whose KIND names one. */
interface ConditionType { name: string; parent: ConditionType | null; reporter: SchemeValue | null }
class ConditionType {
  constructor(name: string, parent: ConditionType | null, reporter?: SchemeValue) { this.name = name; this.parent = parent || null; this.reporter = reporter || null; }
  isa(name: string) { for (let t: ConditionType | null = this; t; t = t.parent) if (t.name === name) return true; return false; }
}
/* One entry of a backtrace. */
interface StackFrame { proc: SchemeValue; frame: SchFrame | null; loc: SchemePlainLoc | null }
class StackFrame { constructor(proc: SchemeValue, frame: SchFrame | null, loc: SchemePlainLoc | null) { this.proc = proc; this.frame = frame; this.loc = loc; } }
/* Where a pair was read: the text it came from and an offset; line (from 1) and column (from 0)
   are computed when first asked for. */
interface SrcInfo extends SchemeSrcInfo { line: number; col: number }
class SrcInfo {
  declare readonly binding?: SchemeSourceBinding;
  constructor(file: string | null, text: string, line = 1, col = 0, binding?: SchemeSourceBinding) {
    this.file = file; this.text = text; this.starts = null; this.line = line; this.col = col; this.binding = binding;
  }
}
interface SrcLoc { info: SrcInfo; off: number; lc: [number, number] | null }
class SrcLoc {
  constructor(info: SrcInfo, off: number) { this.info = info; this.off = off; this.lc = null; }
  get file() { return this.info.file; }
  get line() { return this.where()[0]; }
  get col() { return this.where()[1]; }
  where(): [number, number] {
    if (this.lc) return this.lc;
    const info = this.info;
    if (!info.starts) { const st = [0], t = info.text; for (let i = 0; i < t.length; i++) if (t.charCodeAt(i) === 10) st.push(i + 1); info.starts = st; }
    const st = info.starts; let lo = 0, hi = st.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (st[m] <= this.off) lo = m; else hi = m - 1; }
    return (this.lc = [lo + info.line, this.off - st[lo] + (lo === 0 ? info.col : 0)]);
  }
  plain() { return { file: this.file, line: this.line, col: this.col, ...(this.info.binding && { binding: this.info.binding }) }; }
}
/* Most retained source cells are arguments, not call sites. Store their two
   coordinates in the cell itself; materialize a shareable location only for
   the compiler or debugger that asks. Ordinary cons cells stay two-field pairs. */
class ReadPair extends Pair {
  #source: SrcInfo | SrcLoc;
  #off: number;
  constructor(car: SchemeValue, cdr: SchemeValue, info: SrcInfo, off: number) {
    super(car, cdr); this.#source = info; this.#off = off;
  }
  location() {
    return this.#source instanceof SrcLoc ? this.#source : this.#source = new SrcLoc(this.#source, this.#off);
  }
}
const expandedLocations = new WeakMap<Pair, SrcLoc>();
const pairLocation = (p: object) => p instanceof ReadPair ? p.location() : p instanceof Pair ? expandedLocations.get(p) : undefined;
/* A hash table whose object keys are held weakly (a WeakMap); other keys (numbers, strings,
   booleans) are held strongly in the Map itself. Iteration (keys, ->alist, walk, count) yields the
   strong entries, then the weak entries whose keys are still alive, so an entry can vanish between
   two walks once nothing else refers to its key. */
const canWeak = typeof WeakRef === 'function';
const isObjKey = (k: unknown): k is object => (typeof k === 'object' && k !== null) || typeof k === 'function';
type SchWeakRef = WeakRef<object> | { deref: () => object };
interface WeakTable { wm: WeakMap<object, { v: SchemeValue; ref: SchWeakRef }>; refs: Set<SchWeakRef>; reg: FinalizationRegistry<SchWeakRef> | null }
class WeakTable extends Map<SchemeValue, SchemeValue> {
  constructor() { super(); this.wm = new WeakMap(); this.refs = new Set(); this.reg = typeof FinalizationRegistry === 'function' ? new FinalizationRegistry<SchWeakRef>(r => this.refs.delete(r)) : null; }
  get(k: SchemeValue) { if (isObjKey(k)) { const e = this.wm.get(k); return e ? e.v : undefined; } return super.get(k); }
  has(k: SchemeValue) { return isObjKey(k) ? this.wm.has(k) : super.has(k); }
  set(k: SchemeValue, v: SchemeValue) {
    if (!isObjKey(k)) return super.set(k, v);
    const e = this.wm.get(k);
    if (e) e.v = v;
    else { const ref = canWeak ? new WeakRef(k) : { deref: () => k }; this.wm.set(k, { v, ref }); this.refs.add(ref); if (this.reg) this.reg.register(k, ref, ref); }
    return this;
  }
  delete(k: SchemeValue) {
    if (!isObjKey(k)) return super.delete(k);
    const e = this.wm.get(k); if (!e) return false;
    this.wm.delete(k); this.refs.delete(e.ref); if (this.reg) this.reg.unregister(e.ref); return true;
  }
  clear() { super.clear(); for (const r of this.refs) if (this.reg) this.reg.unregister(r); this.wm = new WeakMap(); this.refs.clear(); }
  get size() { let n = super.size; for (const r of this.refs) { const k = r.deref(); if (k !== undefined && this.wm.has(k)) n++; } return n; }
  *entries(): Generator<[SchemeValue, SchemeValue], undefined, unknown> { yield* super.entries(); for (const r of [...this.refs]) { const k = r.deref(); if (k === undefined) { this.refs.delete(r); continue; } const e = this.wm.get(k); if (e) yield [k, e.v]; } }
  *keys(): Generator<SchemeValue, undefined, unknown> { for (const [k] of this.entries()) yield k; }
  *values(): Generator<SchemeValue, undefined, unknown> { for (const [, v] of this.entries()) yield v; }
  [Symbol.iterator]() { return this.entries(); }
  forEach(f: (v: SchemeValue, k: SchemeValue, m: Map<SchemeValue, SchemeValue>) => void, self?: unknown) { for (const [k, v] of this.entries()) f.call(self, v, k, this); }
}

const NIL = new Nil(), UNSPEC = new Unspecified(), EOF = new Eof();
const MAXS = Number.MAX_SAFE_INTEGER;
const obarray = new Map<string, Sym>();
function intern(name: string) { let s = obarray.get(name); if (!s) { s = new Sym(name); obarray.set(name, s); } return s; }
let gensymCounter = 0;
function gensym(base?: string) { return new Sym((base || 'g') + '%' + (++gensymCounter)); }
const S: { [name: string]: Sym } = {};
for (const n of ['quote', 'quasiquote', 'unquote', 'unquote-splicing', 'lambda', 'define', 'set!', 'if', 'begin', 'let', 'let*', 'letrec',
  'letrec*', 'cond', 'case', 'and', 'or', 'when', 'unless', 'do', 'else', '=>', '...', '_', 'define-syntax', 'syntax-rules', 'define-macro',
  'parameterize', 'guard', 'define-record-type', 'let-values', 'receive', 'assert', 'delay', 'case-lambda', 'named-lambda', 'define-values',
  'let-syntax', 'letrec-syntax', 'include', 'include-ci', 'the-environment', 'while', 'dolist', 'dotimes'])
  S[n] = intern(n);
const isKeyword = (s: SchemeValue) => s instanceof Sym && s.name.length > 1 && s.name[0] === ':';
const chars = new Map<number, Char>();
function mkchar(code: number) { let c = chars.get(code); if (!c) { c = new Char(code); chars.set(code, c); } return c; }

/* ---------- lists ---------- */
function cons(a: SchemeValue, b: SchemeValue) { return new Pair(a, b); }
function list(...xs: SchemeValue[]) { let r: Pair | Nil = NIL; for (let i = xs.length - 1; i >= 0; i--) r = new Pair(xs[i], r); return r; }
function listOf(arr: readonly SchemeValue[], tail?: SchemeValue): SchemeValue { let r: SchemeValue = tail === undefined ? NIL : tail; for (let i = arr.length - 1; i >= 0; i--) r = new Pair(arr[i], r); return r; }
function arr(x: SchemeValue) { const out: SchemeValue[] = []; let left = LONG_LIST; while (x instanceof Pair) { out.push(x.car); x = x.cdr; if (--left === 0) finite(x); } if (x !== NIL) throw new SchemeError('wrong-type-argument', 'Expected a proper list', x); return out; }
/* A list this long is looked at once for a cycle, which would otherwise fill the memory. */
const LONG_LIST = 1 << 20;
function finite(x: SchemeValue) { if (properLength(x) === Infinity) throw new SchemeError('wrong-type-argument', 'Expected a proper list, got a circular one'); }
/* Infinity for a circular spine, -1 for an improper one. Advance the tortoise every other pair. */
function properLength(x: SchemeValue) {
  let slow = x, n = 0;
  while (x instanceof Pair) {
    x = x.cdr;
    if (x === slow) return Infinity;
    if ((++n & 1) === 0) slow = (slow as Pair).cdr;
  }
  return x === NIL ? n : -1;
}
function isList(x: SchemeValue) { const n = properLength(x); return n >= 0 && n !== Infinity; }
const car = (x: SchemeValue) => { if (!(x instanceof Pair)) throw typeErr('pair', x, 'car'); return x.car; };
const cdr = (x: SchemeValue) => { if (!(x instanceof Pair)) throw typeErr('pair', x, 'cdr'); return x.cdr; };
const truthy = (x: SchemeValue) => x !== false;

/* ---------- errors ---------- */
// Reporting uses only data captured by the evaluator, not properties of the thrown value.
type ConditionData = { kind: string; shadow?: SchSnapshot } &
  ({ message: string; irritants: SchemeValue[] } | { raised: SchemeValue });
const conditionData = new WeakMap<object, ConditionData>();
const liveConditionKind = (error: unknown) => conditionData.get(error as object)?.kind;
function liveConditionIrritants(error: unknown) {
  const data = conditionData.get(error as object);
  return data && 'irritants' in data ? data.irritants.slice() : undefined;
}
interface SchemeError extends Omit<SchCoreError, 'shadow'> {}
class SchemeError extends Error {
  constructor(kind: string, message: string, irritants?: SchemeValue, payload?: SchemeValue) {
    super(message);
    // Unknown arrays may be proxies. Retain them for the ordinary condition API, but do
    // not enumerate them for reports. Only the evaluator can register an array as owned.
    const array = Array.isArray(irritants), captured: SchemeValue[] = [];
    this.kind = kind; this.irritants = irritants === undefined ? [] : array ? irritants : [irritants]; this.payload = payload;
    if (debugVector(irritants)) {
      for (let i = 0; i < Math.min(irritants.length, 64); i++) captured.push(dataSlot(irritants, i));
      if (irritants.length > 64) captured.push(intern('…'));
    } else if (!array && irritants !== undefined) captured.push(irritants);
    conditionData.set(this, { kind, message: typeof message === 'string' ? message : '', irritants: captured });
  }
}
interface Raise extends Omit<SchemeRaise, 'shadow'> {}
class Raise extends Error {
  constructor(obj: SchemeValue, continuable: boolean) {
    super('raised'); this.obj = obj; this.continuable = continuable;
    conditionData.set(this, { kind: 'raise', raised: obj });
  }
}
interface Escape extends SchemeEscape {}
class Escape {
  declare readonly commandQuit?: true;
  constructor(tag: object, vals: SchemeValue[]) {
    this.tag = tag; this.vals = vals;
    if (TS.handlingCommandQuit) this.commandQuit = true;
  }
}
const writeIrritant = (value: SchemeValue) => TS.liveEvaluation ? writePreview(value) : write(value);
function typeErr(expected: string, got: SchemeValue, who?: string) { return new SchemeError('wrong-type-argument', `${who ? who + ': ' : ''}expected ${expected}, got ${writeIrritant(got)}`, allocatedVector([got])); }
function err(msg: string, ...irritants: SchemeValue[]) { return new SchemeError('error', msg, allocatedVector(irritants)); }
function errorMessage(e: unknown) {
  if (e instanceof SchemeError) {
    const t = ctypes.get(e.kind), r = t ? reporterOf(t) : null;
    if (r) { try { return reportWith(r, e); } catch (x) { /* fall back to the plain report */ } }
    return e.message + (e.kind === 'error' && e.irritants.length ? ' ' + e.irritants.map(x => write(x)).join(' ') : '');
  }
  if (e instanceof Raise) return 'Uncaught exception: ' + write(e.obj);
  if (e instanceof RangeError) return 'Stack overflow';
  return e && (e as Error).message ? (e as Error).message : String(e);
}
/* Live jobs must settle even if a condition contains cycles or arbitrary host objects.
   Report without running a user printer or a condition reporter on the input/transport loop. */
function liveErrorMessage(error: unknown): string {
  const limit = 512, data = conditionData.get(error as object);
  if (!data) return Interrupt.has(error) ? 'Evaluation interrupted' : 'Unable to report the Scheme condition';
  if ('raised' in data) return 'Uncaught exception: ' + debugText(data.raised, limit - 20);
  let message = data.message;
  if (message.length > limit) return message.slice(0, limit - 1) + '…';
  if (data.kind === 'error') for (const value of data.irritants) {
    if (message.length >= limit - 1) break;
    message += ' ' + debugText(value, limit - message.length - 1);
  }
  return message;
}

/* ---------- condition types ---------- */
/* Every SchemeError is a condition whose type is named by its kind. quit and scheme-interrupt are
   not errors (as in Emacs); a kind nobody declared is a child of error. */
const ctypes = new Map<string, ConditionType>();
function conditionType(kind: SchemeValue): ConditionType {
  if (kind instanceof ConditionType) return kind;
  const name = kind instanceof Sym ? kind.name : String(kind);
  let t = ctypes.get(name);
  if (!t) { t = new ConditionType(name, name === 'error' ? null : conditionType('error'), null); ctypes.set(name, t); }
  return t;
}
function defineConditionType(name: string | Sym, parent: SchemeValue, reporter?: SchemeValue) {
  name = name instanceof Sym ? name.name : String(name);
  const p = parent === null || parent === false || parent === undefined ? null : conditionType(parent);
  for (let q = p; q; q = q.parent) if (q.name === name) throw new SchemeError('error', 'define-condition-type: ' + name + ' cannot be its own ancestor', []);
  let t = ctypes.get(name);
  if (t) { t.parent = p; t.reporter = reporter || null; } else { t = new ConditionType(name, p, reporter); ctypes.set(name, t); }
  return t;
}
const reporterOf = (t: ConditionType) => { for (let c: ConditionType | null = t; c; c = c.parent) if (c.reporter) return c.reporter; return null; };
function reportWith(r: SchemeValue, c: SchemeValue) { if (typeof r === 'string') return r; const p = makeStringOutputPort(); callProc(r, [c, p]); return p.string(); }
function conditionIs(e: unknown, kind: string | Sym) { return e instanceof SchemeError && conditionType(e.kind).isa(kind instanceof Sym ? kind.name : kind); }
const isErrorCondition = (e: unknown) => e instanceof SchemeError && conditionType(e.kind).isa('error');
defineConditionType('error', null); defineConditionType('quit', null); defineConditionType('scheme-interrupt', null);
defineConditionType('command-interrupted', 'quit');
for (const k of ['user-error', 'wrong-type-argument', 'unbound-variable', 'range-error', 'file-error', 'process-error', 'module-error', 'server-only', 'edit-conflict', 'timeout',
  'http-error', 'wrong-number-of-arguments', 'divide-by-zero', 'syntax-error', 'read-error', 'assertion-failed', 'recursion-depth', 'control-error',
  'buffer-read-only', 'search-failed', 'beginning-of-buffer', 'end-of-buffer', 'beginning-of-line', 'end-of-line', 'scan-error', 'void-function',
  'invalid-regexp', 'setting-constant', 'ship-error', 'job-error', 'no-worker', 'thread-died', 'thread-cancelled',
  'invalid-wall-time', 'wall-time-gap', 'wall-time-fold']) defineConditionType(k, 'error');
defineConditionType('cannot-block', 'control-error'); defineConditionType('args-out-of-range', 'range-error'); defineConditionType('end-of-file', 'read-error'); defineConditionType('thread-timeout', 'timeout');

/* ---------- signalling: handlers run before unwinding ---------- */
/* HANDLERS is the dynamic stack of exception handlers, innermost first: { h, js, next }. A Scheme
   handler (js false) is called with the condition; a JS handler with (condition, continuable) and
   may return DECLINE to pass it on. A handler runs where the condition was raised, with the outer
   handlers installed; returning from one for raise is an error, for raise-continuable it resumes.
   Errors a JS primitive throws are routed here by the innermost Scheme call site that sees them
   while a handler is installed (the try/catch is only paid then); `signalled` marks a condition
   every handler has seen, so outer call sites let it pass (the mark is cleared once it is past
   every handler). Quit and scheme-interrupt conditions reach only JS handlers. */
const DECLINE = { toString() { return '#<decline>'; } };
let handlers: SchHandler | null = null;
let restarts: SchRestartLink | null = null;                 // innermost first: { r: Restart, next }
const isPassive = (o: unknown) => (hooks.isQuit && hooks.isQuit(o)) || (o instanceof SchemeError && (o.kind === 'scheme-interrupt' || o.kind === 'quit'));
const isCommandQuit = (e: unknown) => e instanceof SchemeError && e.kind === 'command-interrupted';
function signal(obj: SchemeValue, continuable: boolean): SchemeValue {
  const top = handlers;
  if (obj instanceof SchemeError) { obj.signalled = true; if (top !== null) rememberConditionStack(obj); }
  if (top !== null) {
    const passive = isPassive(obj);
    const outerQuit = TS.handlingCommandQuit;
    if (isCommandQuit(obj)) TS.handlingCommandQuit = true;
    try {
      for (let n: SchHandler | null = top; n !== null; n = n.next) {
        if (passive && !n.js) continue;
        handlers = n.next;
        let v;
        try { v = n.js ? n.h(obj, continuable) : callProc(n.h, [obj]); }
        catch (e) { if (e instanceof SchemeError || e instanceof Raise) e.signalled = true; throw e; }
        if (n.js && v === DECLINE) continue;
        if (continuable) return v;
        signal(err('Exception handler returned from a non-continuable raise of ' + (obj instanceof SchemeError ? errorMessage(obj) : write(obj)), obj), false);
      }
    } finally { handlers = top; TS.handlingCommandQuit = outerQuit; }
  }
  if (obj instanceof SchemeError) throw obj;
  const r = new Raise(obj, continuable); r.signalled = true; if (top !== null) rememberConditionStack(r);
  throw r;
}
/* Install the JS handler H(condition, continuable) -> value or DECLINE around THUNK (a JS function). */
function withHandler<T>(h: SchJsHandler, thunk: () => T): T {
  const saved = handlers;
  handlers = { h, js: true, next: saved };
  try { return thunk(); } finally { handlers = saved; }
}

/* ---------- restarts ---------- */
/* Restarts are established for the dynamic extent of a thunk and invoked by throwing an Unwind to
   the establishing point, which then calls the restart's procedure with the arguments. Handlers
   run before unwinding, so they see every restart established between them and the raise. */
function establish(rs: Restart[], tag: object, run: () => SchemeValue, tailOk: boolean): SchemeValue {
  const saved = restarts, s = sp;
  let chain: SchRestartLink | null = saved;
  for (let i = rs.length - 1; i >= 0; i--) chain = { r: rs[i], next: chain };
  restarts = chain;
  try { return run(); }
  catch (e) {
    if (!(e instanceof Unwind) || e.tag !== tag) throw e;
    sp = s; restarts = saved;
    const r = e.a as Restart;
    if (r.js) return (r.fn as (...args: SchemeValue[]) => SchemeValue)(...e.b);
    return tailOk ? new TailCall(r.fn, e.b) : callProc(r.fn, e.b);
  } finally { restarts = saved; }
}
const restartName = (x: SchemeValue) => x instanceof Sym ? x : typeof x === 'string' ? intern(x) : false;
function withRestarts(specs: (Restart | SchemeRestartSpec)[], thunk: () => SchemeValue) {
  const tag = {};
  return establish(specs.map(s => s instanceof Restart ? s : new Restart(restartName(s.name), s.report, s.interactive, s.fn, tag, true)), tag, thunk, false);
}
function computeRestarts() { const out: Restart[] = []; for (let n = restarts; n; n = n.next) out.push(n.r); return out; }
function findRestart(x: SchemeValue): Restart | null {
  if (x instanceof Restart) { for (let n = restarts; n; n = n.next) if (n.r === x) return x; return null; }
  const name = restartName(x);
  for (let n = restarts; n; n = n.next) if (n.r.name === name) return n.r;
  return null;
}
function invokeRestart(x: SchemeValue, args?: SchemeValue[]): never {
  const r = findRestart(x);
  if (!r) throw new SchemeError('control-error', x instanceof Restart ? 'Restart is not active: ' + write(x) : 'No restart named ' + write(x) + ' is active', [x]);
  throw new Unwind(r.tag, r, args || []);
}
function restartArgs(r: Restart): SchemeValue[] {
  if (r.interactive) return r.js ? (r.interactive as (r: Restart) => SchemeValue[])(r) : arr(callProc(r.interactive, []));
  if (hooks.restartArgs) return hooks.restartArgs(r) || [];
  return [];
}
function restartReport(r: Restart) {
  if (typeof r.report === 'string') return r.report;
  if (typeof r.report === 'function') { if (r.js) return String((r.report as (r: Restart) => string)(r)); const p = makeStringOutputPort(); callProc(r.report, [p]); return p.string(); }
  return r.name ? r.name.name : 'anonymous restart';
}
const USE_VALUE = intern('use-value'), STORE_VALUE = intern('store-value');
/* An unbound variable offers use-value (a value for this reference) and store-value (define the
   variable and go on), here at the reference. */
function unboundRef(box: Box, name: string) {
  const tag = {};
  siteProc = null;
  const need = (v: SchemeValue) => { if (v === undefined) throw new SchemeError('wrong-number-of-arguments', name + ': the restart needs a value', []); return v; };
  return establish([
    new Restart(USE_VALUE, `Specify a value to use instead of ${name}.`, null, (v: SchemeValue) => need(v), tag, true),
    new Restart(STORE_VALUE, `Define ${name} to a given value.`, null, (v: SchemeValue) => { box.value = need(v); return v; }, tag, true),
  ], tag, () => signal(new SchemeError('unbound-variable', `Unbound variable: ${name}`, [intern(name)]), false), false);
}
function unboundSet(box: Box, name: string, v: SchemeValue) {
  const tag = {};
  siteProc = null;
  const store = (x: SchemeValue) => { box.value = x === undefined ? v : x; return UNSPEC; };
  return establish([
    new Restart(USE_VALUE, `Define ${name} to a given value (or the one being assigned) and go on.`, null, store, tag, true),
    new Restart(STORE_VALUE, `Define ${name} to a given value (or the one being assigned) and go on.`, null, store, tag, true),
  ], tag, () => signal(new SchemeError('unbound-variable', `Unbound variable: ${name}`, [intern(name)]), false), false);
}

/* ---------- reader ---------- */
const DELIM = /[\s()\[\]"';`,]/;
const LINE_JOIN = /[ \t]*\r?\n[ \t]*/y;
const NAMED_CHARS: { [name: string]: number } = { space: 32, newline: 10, tab: 9, nul: 0, null: 0, return: 13, escape: 27, esc: 27, delete: 127, del: 127, backspace: 8, alarm: 7, linefeed: 10, altmode: 27, rubout: 127 };
/* Every pair gets a location relative to the selected text's origin. */
function reader(src: string, opts?: string | SchemeSourceOrigin | null, foldCase = false) {
  let i = 0, comment = -1;   // where the outermost comment that is being read begins, or -1
  const info = typeof opts === 'string' ? new SrcInfo(opts, src) : new SrcInfo(opts?.file ?? null, src, opts?.line, opts?.col, opts?.binding);
  function skip() {
    for (;;) {
      while (i < src.length && /\s/.test(src[i])) i++;
      if (src[i] === ';') { while (i < src.length && src[i] !== '\n') i++; continue; }
      if (src[i] === '#' && src[i + 1] === '|') {
        const outer = comment; if (outer < 0) comment = i;
        let d = 1; i += 2;
        while (i < src.length && d) {
          if (src[i] === '|' && src[i + 1] === '#') { d--; i += 2; }
          else if (src[i] === '#' && src[i + 1] === '|') { d++; i += 2; }
          else i++;
        }
        if (d) eof();
        comment = outer; continue;
      }
      if (src[i] === '#' && src[i + 1] === ';') { const outer = comment; if (outer < 0) comment = i; i += 2; form(); comment = outer; continue; }
      if (src[i] === '#' && src[i + 1] === '!') {
        const directive = src.startsWith('#!fold-case', i) ? '#!fold-case' : '#!no-fold-case';
        const end = i + directive.length;
        if (src.startsWith(directive, i) && (end === src.length || DELIM.test(src[end]))) {
          foldCase = directive === '#!fold-case'; i = end; continue;
        }
      }
      return;
    }
  }
  function eof() { throw new SchemeError('end-of-file', 'Unexpected end of input'); }
  function readString(end = '"') {
    let start = ++i, s = '';
    while (i < src.length && src[i] !== end) {
      if (src[i] === '\\') {
        s += src.slice(start, i);
        i++; const e = src[i++];
        if (e === undefined) eof();
        if (e === 'n') s += '\n'; else if (e === 't') s += '\t'; else if (e === 'r') s += '\r'; else if (e === 'e') s += '\x1b'; else if (e === 'a') s += '\x07';
        else if (e === 'b') s += '\b';
        else if (e === '0') s += '\0';
        else if (e === 'x') {
          let j = i;
          while (j < src.length && /[0-9a-fA-F]/.test(src[j])) j++;
          if (j === src.length) eof();
          const code = parseInt(src.slice(i, j), 16);
          if (!Number.isInteger(code) || code > 0x10ffff) throw new SchemeError('read-error', 'Bad hexadecimal string escape');
          s += String.fromCodePoint(code);
          i = src[j] === ';' ? j + 1 : j;
        }
        else {
          // A backslash, blanks, a line end and the next line's indentation stand for nothing.
          LINE_JOIN.lastIndex = i - 1;
          if (LINE_JOIN.test(src)) i = LINE_JOIN.lastIndex; else s += e;
        }
        start = i;
      } else i++;
    }
    if (i >= src.length) eof();
    return s + src.slice(start, i++);
  }
  function readChar() {
    i += 2;
    if (i === src.length) eof();
    let j = i; while (j < src.length && !DELIM.test(src[j])) j++;
    if (j === i) { const cp = src.codePointAt(i)!; i += cp > 0xffff ? 2 : 1; return mkchar(cp); }
    const tok = src.slice(i, j);
    if ([...tok].length === 1) { i = j; return mkchar(tok.codePointAt(0)!); }
    const code = /^x[0-9a-fA-F]+$/.test(tok) ? parseInt(tok.slice(1), 16) : NAMED_CHARS[tok.toLowerCase()];
    if (!(code <= 0x10ffff)) throw new SchemeError('read-error', 'Unknown character #\\' + tok);
    i = j; return mkchar(code);
  }
  function located(items: SchemeValue[], offs: number[], start: number, tail: SchemeValue) {
    let p = tail;
    for (let k = items.length - 1; k >= 0; k--) p = new ReadPair(items[k], p, info, k === 0 ? start : offs[k]);
    return p;
  }
  function readList(close: string): SchemeValue {
    const start = i;
    i++; const items: SchemeValue[] = [], offs: number[] = [];
    for (;;) {
      skip();
      if (i >= src.length) eof();
      if (src[i] === close) { i++; return located(items, offs, start, NIL); }
      if (src[i] === ')' || src[i] === ']') throw new SchemeError('read-error', `Unexpected ${src[i++]}`);
      if (src[i] === '.' && (i + 1 >= src.length || DELIM.test(src[i + 1])) && items.length) {
        i++; const tail = form(); skip();
        if (i >= src.length) eof();
        if (src[i++] !== close) throw new SchemeError('read-error', 'Bad dotted list');
        return located(items, offs, start, tail);
      }
      offs.push(i);
      items.push(form());
    }
  }
  function quoted(head: Sym, at: number) {
    skip(); const off = i, x = form();
    return new ReadPair(head, new ReadPair(x, NIL, info, off), info, at);
  }
  function form(): SchemeValue {
    skip();
    if (i >= src.length) eof();
    const c = src[i];
    if (c === '(') return readList(')');
    if (c === '[') return readList(']');
    if (c === ')' || c === ']') { i++; throw new SchemeError('read-error', `Unexpected ${c}`); }
    if (c === "'") { i++; return quoted(S.quote, i - 1); }
    if (c === '`') { i++; return quoted(S.quasiquote, i - 1); }
    if (c === ',') { i++; if (src[i] === '@') { i++; return quoted(S['unquote-splicing'], i - 2); } return quoted(S.unquote, i - 1); }
    if (c === '"') return readString();
    if (c === '#') {
      const d = src[i + 1];
      if (d === undefined) eof();
      if (d === '(') { i++; return allocatedVector(arr(readList(')'))); }
      if (d === '\\') return readChar();
      if (d === 't' || d === 'f') { let j = i + 1; while (j < src.length && !DELIM.test(src[j])) j++; const tok = src.slice(i + 1, j); i = j; if (tok === 't' || tok === 'true') return true; if (tok === 'f' || tok === 'false') return false; throw new SchemeError('read-error', 'Bad # syntax: #' + tok); }
      if (d === ':') { i += 2; let j = i; while (j < src.length && !DELIM.test(src[j])) j++; const name = src.slice(i, j); i = j; return intern(':' + name); }
      if (/[xbodei]/i.test(d)) {
        let j = i + 2; while (j < src.length && !DELIM.test(src[j])) j++;
        const tok = src.slice(i, j); i = j;
        const n = parseNumber(tok);
        if (n === false) throw new SchemeError('read-error', 'Bad number: ' + tok);
        return n;
      }
      if (d === '!') { let j = i; while (j < src.length && !DELIM.test(src[j])) j++; const tok = src.slice(i + 2, j); i = j; if (tok === 'eof') return EOF; if (tok === 'unspecific' || tok === 'void') return UNSPEC; if (tok === 'default' || tok === 'optional' || tok === 'rest' || tok === 'key') return intern('#!' + tok); return form(); }
      i++; throw new SchemeError('read-error', 'Bad # syntax');
    }
    let j = i;
    if (src[i] === '|') return intern(readString('|'));
    while (j < src.length && !DELIM.test(src[j])) j++;
    const raw = src.slice(i, j), tok = foldCase ? foldString(raw) : raw; i = j;
    const n = parseNumber(tok);
    if (n !== false) return n;
    if (tok === '.') throw new SchemeError('read-error', 'Unexpected .');
    if (tok.length > 1 && tok[tok.length - 1] === ':' && tok[0] !== ':') return intern(':' + tok.slice(0, -1));
    return intern(tok);
  }
  return { form, location: (off: number) => new SrcLoc(info, off), get comment() { return comment; }, get done() { skip(); return i >= src.length; }, get foldCase() { return foldCase; }, get pos() { return i; }, set pos(v: number) { i = v; } };
}
function read(src: string) { return reader(src).form(); }
/* Every datum in SRC. An error in a named source tells the line: that of the unfinished comment or form
   if SRC ends too early, else where the reader stopped. */
function readAll(src: string, opts?: string | SchemeSourceOrigin | null, foldCase = false) {
  const r = reader(src, opts, foldCase), out: SchemeValue[] = [];
  let start = 0;
  try { while (!r.done) { start = r.pos; out.push(r.form()); } }
  catch (e) {
    if (!(e instanceof SchemeError)) throw e;
    const early = e.kind === 'end-of-file', loc = r.location(!early ? r.pos - 1 : r.comment < 0 ? start : r.comment);
    throw loc.file ? new SchemeError(e.kind, `${e.message}${!early ? '' : r.comment < 0 ? ' in the form' : ' in the comment'} at ${loc.file}:${loc.line}`, e.irritants) : e;
  }
  return out;
}
function readInput(src: string): SchemeInputStatus {
  const r = reader(src);
  try {
    if (r.done) return { complete: true, empty: true };
    do { r.form(); } while (!r.done);
    return { complete: true };
  } catch (e) {
    if (e instanceof SchemeError && e.kind === 'end-of-file') return { complete: false };
    return { complete: true, error: e };
  }
}
/* The source location of a pair read or a procedure's lambda form: { file, line, col } or null. */
function sourceLocation(x: SchemeValue | SrcLoc) {
  const l = typeof x === 'function' ? (x as SchemeProcedure).loc as SrcLoc | null | undefined : x instanceof SrcLoc ? x : x && typeof x === 'object' ? pairLocation(x) : null;
  return l ? l.plain() : null;
}

/* ---------- printer ---------- */
const CHAR_NAMES: { [code: number]: string } = { 32: 'space', 10: 'newline', 9: 'tab', 0: 'nul', 13: 'return', 27: 'escape', 127: 'delete', 8: 'backspace', 7: 'alarm' };
function writeString(s: string) { return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t') + '"'; }
type WriteMode = 'write' | 'shared' | 'simple';
type PrintNode = Pair | SchemeValue[] | Values;
const printNode = (v: SchemeValue): v is PrintNode => v instanceof Pair || Array.isArray(v) || v instanceof Values;
const printClose = Symbol(), printTail = Symbol(), printSpace = Symbol();
/* First find repeated objects by identity. Seeing one still on the DFS stack means a
   cycle: ordinary write needs labels then, but must not label a shared acyclic graph. */
function datumLabels(x: PrintNode, mode: WriteMode) {
  const finished = new Map<SchemeValue, boolean>(), work: (SchemeValue | typeof printClose)[] = [x];
  let repeated: Map<SchemeValue, number> | undefined, cyclic = false;
  while (work.length) {
    const v = work.pop();
    if (v === printClose) { finished.set(work.pop() as PrintNode, true); continue; }
    if (!printNode(v)) continue;
    const done = finished.get(v);
    if (done !== undefined) {
      if (!done) {
        if (mode === 'simple') throw err('write-simple: cannot write circular data');
        cyclic = true;
      }
      if (mode !== 'simple') (repeated ??= new Map()).set(v, -1);
      continue;
    }
    finished.set(v, false);
    work.push(v, printClose);
    if (v instanceof Pair) work.push(v.cdr, v.car);
    else { const vs = Array.isArray(v) ? v : (v as Values).vals; for (let i = vs.length - 1; i >= 0; i--) work.push(vs[i]); }
  }
  return cyclic || mode === 'shared' ? repeated : undefined;
}
function write(x: SchemeValue, display = false, mode: WriteMode = 'write'): string {
  if (!printNode(x)) return writeAtom(x, display);
  const labels = datumLabels(x, mode);
  const work: (SchemeValue | typeof printClose | typeof printTail | typeof printSpace)[] = [x];
  let out = '', next = 0;
  while (work.length) {
    const v = work.pop();
    if (v === printClose) { out += ')'; continue; }
    if (v === printSpace) { out += ' '; continue; }
    if (v === printTail) {
      const tail = work.pop() as SchemeValue;
      if (tail === NIL) out += ')';
      else if (tail instanceof Pair && !labels?.has(tail)) { out += ' '; work.push(tail.cdr, printTail, tail.car); }
      else { out += ' . '; work.push(printClose, tail); }
      continue;
    }
    if (!printNode(v)) { out += writeAtom(v, display); continue; }
    const label = labels?.get(v);
    if (label !== undefined) {
      if (label >= 0) { out += '#' + label + '#'; continue; }
      out += '#' + next + '='; labels!.set(v, next++);
    }
    if (v instanceof Pair) {
      // Abbreviating (quote x) hides its cdr; don't hide a label definition or reference.
      if (v.cdr instanceof Pair && v.cdr.cdr === NIL && !labels?.has(v.cdr)) {
        const q = v.car === S.quote ? "'" : v.car === S.quasiquote ? '`' : v.car === S.unquote ? ',' : v.car === S['unquote-splicing'] ? ',@' : null;
        if (q) { out += q; work.push(v.cdr.car); continue; }
      }
      out += '('; work.push(v.cdr, printTail, v.car);
    } else {
      const vs = Array.isArray(v) ? v : (v as Values).vals;
      if (Array.isArray(v)) { out += '#('; work.push(printClose); }
      for (let i = vs.length - 1; i >= 0; i--) { work.push(vs[i]); if (i) work.push(printSpace); }
    }
  }
  return out;
}
function writeAtom(x: SchemeValue, display: boolean): string {
  if (x === true) return '#t'; if (x === false) return '#f';
  if (x === NIL) return '()';
  if (x === undefined) return '#<undefined>';
  if (x === null) return '#<null>';
  if (isId(x)) {
    const n = x.name;
    if (display) return n;
    if (!n || /[\s()[\]{}"';|\\`,]/.test(n) || n === '.' || (n.endsWith(':') && n[0] !== ':')
        || (n[0] === '#' && !/^#!(?:optional|rest|key|default)$/.test(n))
        || /^[+-]?(?:\d+\/\d+|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|(?:inf|nan)\.0)$/i.test(n))
      return '|' + n.replace(/[|\\]/g, '\\$&') + '|';
    return n;
  }
  if (typeof x === 'number') return writeNumber(x);
  if (typeof x === 'bigint') return x.toString();
  if (typeof x === 'string') return display ? x : writeString(x);
  if (x instanceof Char) return display ? String.fromCodePoint(x.code) : '#\\' + (CHAR_NAMES[x.code] || (x.code < 32 ? 'x' + x.code.toString(16) : String.fromCodePoint(x.code)));
  if (typeof x === 'function') return '#<procedure' + ((x as SchemeProcedure).procName ? ' ' + (x as SchemeProcedure).procName : '') + '>';
  if (x instanceof Param) return '#<parameter' + (x.name ? ' ' + x.name : '') + '>';
  if (x instanceof WeakTable) return '#<weak-hash-table ' + x.size + '>';
  if (x instanceof Map) return '#<hash-table ' + x.size + '>';
  if (x instanceof Record) return writeRecord(x);
  if (x instanceof RecordType) return '#<record-type ' + x.name + '>';
  if (x instanceof Unspecified || x instanceof Eof || x instanceof Nil) return x.toString();
  if (x && typeof (x as SchemeForeign).__print === 'function') return (x as SchemeForeign).__print();
  if (x instanceof SchemeError) return '#<error ' + writeString(x.message) + '>';
  if (x instanceof Port) return '#<' + (x.input ? 'input-' : '') + (x.output ? 'output-' : '') + 'port' + (x.name ? ' ' + x.name : '') + ' ' + objectHash(x) + '>';
  if (x instanceof Environment) return x === GLOBAL_ENV ? '#<environment system-global-environment>' : '#<environment ' + objectHash(x) + '>';
  if (x instanceof ConditionType) return '#<condition-type ' + x.name + '>';
  if (x instanceof Restart) return '#<restart ' + (x.name ? x.name.name : 'anonymous') + ' ' + objectHash(x) + '>';
  if (x instanceof StackFrame) { const l = x.loc; return '#<stack-frame ' + (x.proc && (x.proc as SchemeProcedure).procName || 'anonymous') + (l ? ' ' + (l.file || '') + ':' + l.line + ':' + l.col : '') + '>'; }
  if (x instanceof Error) return '#<js-error ' + writeString(String(x.message)) + '>';
  if (typeof x === 'object') { const c = x.constructor && x.constructor.name; return '#<' + (c && c !== 'Object' ? c : 'object') + ' ' + objectHash(x) + '>'; }
  return String(x);
}
function writeNumber(x: number) {
  if (Number.isInteger(x)) return x <= MAXS && x >= -MAXS ? String(x) : (s => s.includes('e') ? s : s + '.')(String(x));
  if (Number.isFinite(x)) { const s = String(x); return s.includes('.') || s.includes('e') ? s : s + '.0'; }
  return x > 0 ? '+inf.0' : x < 0 ? '-inf.0' : '+nan.0';
}
/* Records print as #<type N> handles (N is the object's hash number) unless the type has a printer,
   which is called as (printer record port). */
function writeRecord(x: Record) {
  const pr = x.type.printer;
  if (pr) {
    const p = makeStringOutputPort();
    try { callProc(pr, [x, p]); return p.string(); } catch (e) { if (e instanceof Escape || e instanceof Unwind) throw e; }
  }
  return '#<' + x.type.name + ' ' + objectHash(x) + '>';
}
const hashes = new WeakMap<object, number>(); let hashN = 0;
function objectHash(x: unknown) { if (!isObjKey(x)) return false; let h = hashes.get(x); if (!h) { h = ++hashN; hashes.set(x, h); } return h; }
const display = (x: SchemeValue) => write(x, true);

/* A bounded, side-effect-free summary for inspectors and traces. Do not call user printers,
   stringify big integers of arbitrary size, or walk an entire list/vector to count its items. */
function writePreview(x: SchemeValue, limit = 240): string {
  limit = Number.isFinite(limit) ? Math.floor(limit) : 240;
  if (limit <= 0) return '';
  let out = '', truncated = false;
  const active = new Set<object>();
  const add = (s: string) => {
    const room = limit - out.length;
    if (s.length > room) truncated = true;
    out += s.slice(0, room);
  };
  const label = (kind: string, name?: string | null) => { add('#<' + kind); if (name) { add(' '); add(name); } add('>'); };
  const quoted = (s: string) => {
    add('"');
    const room = limit - out.length;
    if (room <= 0) { truncated = true; return; }
    const clipped = s.length >= room;
    add(writeString(clipped ? s.slice(0, Math.max(0, room - 2)) + '…' : s).slice(1));
  };
  function visit(v: SchemeValue, depth: number) {
    if (out.length >= limit) return;
    if (v instanceof Pair || Array.isArray(v) || v instanceof Values) {
      if (active.has(v)) { add('#<cycle>'); return; }
      if (depth >= 8) { add('…'); return; }
      active.add(v);
      if (v instanceof Pair) {
        add('(');
        const spine = [v];
        let at = v;
        for (;;) {
          visit(at.car, depth + 1);
          if (out.length >= limit || at.cdr === NIL) break;
          if (!(at.cdr instanceof Pair) || active.has(at.cdr)) { add(' . '); visit(at.cdr, depth + 1); break; }
          add(' '); at = at.cdr; active.add(at); spine.push(at);
        }
        add(')');
        for (const p of spine) active.delete(p);
      } else {
        const vs = v instanceof Values ? v.vals : v;
        add(v instanceof Values ? '#<values' : '#(');
        for (let i = 0; i < vs.length && out.length < limit; i++) {
          if (i || v instanceof Values) add(' ');
          visit(vs[i], depth + 1);
        }
        add(v instanceof Values ? '>' : ')');
        active.delete(v);
      }
      return;
    }
    if (typeof v === 'string') { quoted(v); return; }
    if (v instanceof Sym || v instanceof Alias) {
      const s = v.name.slice(0, limit - out.length + 1);
      if (!s) add('||');
      else if (v instanceof Sym && /[\s()"';|]/.test(s)) { add('|'); add(s); add('|'); }
      else add(s);
      return;
    }
    if (typeof v === 'bigint' && (v > PREVIEW_BIGINT_LIMIT || v < -PREVIEW_BIGINT_LIMIT)) { add(v < 0n ? '-#<large integer>' : '#<large integer>'); return; }
    if (typeof v === 'function') { label('procedure', (v as SchemeProcedure).procName); return; }
    if (v instanceof Record) { label('record', v.type.name); return; }
    if (v instanceof RecordType) { label('record-type', v.name); return; }
    if (v instanceof Param) { label('parameter', v.name); return; }
    if (v instanceof Port) { label('port', v.name); return; }
    if (v instanceof ConditionType) { label('condition-type', v.name); return; }
    if (v instanceof Restart) { label('restart', v.name ? v.name.name : null); return; }
    if (v instanceof Error) { add('#<error '); if (typeof v.message === 'string') quoted(v.message); add('>'); return; }
    if (v instanceof Environment) { label('environment'); return; }
    if (v instanceof WeakTable || v instanceof Map) { label(v instanceof Map ? 'hash-table' : 'weak-hash-table', String(v.size)); return; }
    if (v instanceof Char && (!Number.isInteger(v.code) || v.code < 0 || v.code > 0x10ffff)) { label('character'); return; }
    if (v === null || typeof v !== 'object' || v instanceof Char || v === NIL || v === UNSPEC || v === EOF) add(write(v));
    else label('object');
  }
  visit(x, 0);
  return truncated ? out.slice(0, limit - 1) + '…' : out;
}
const PREVIEW_BIGINT_LIMIT = 10n ** 128n;

/* Shallow data children for debugger pages. No user printer, __inspect, property lookup
   on a foreign value, or user iterator. The explicit inspector is a separate operation. */
function* debugParts(x: SchemeValue, read = dataSlot): Generator<[string, SchemeValue]> {
  if (x === null || typeof x !== 'object') return;
  if (Pair.has(x)) { yield ['car', read(x, 'car')]; yield ['cdr', read(x, 'cdr')]; }
  else if (debugVector(x)) {
    for (let i = 0; i < x.length; ++i) yield [String(i), read(x, i)];
  } else if (debugRecords.has(x)) {
    const { labels, fields } = debugRecords.get(x)!;
    for (let i = 0; i < labels.length; ++i) {
      const label = dataSlot(labels, i);
      yield [typeof label === 'string' ? label : String(i), read(fields, i)];
    }
  } else {
    let entries: MapIterator<[SchemeValue, SchemeValue]>;
    try { entries = Map.prototype.entries.call(x); } catch { return; } // intrinsic brand check
    for (const [k, v] of entries) yield [debugText(k, 64), v];
  }
}
function debugText(value: SchemeValue, limit: number): string {
  // Copy only a bounded prefix into trusted printer data. Never print the foreign object itself.
  let left = Math.min(256, limit);
  const copies = new Map<object, SchemeValue>();
  function copy(x: SchemeValue, depth: number): SchemeValue {
    if (--left < 0 || depth > 8) return intern('…');
    if (typeof x === 'function') return opaque;
    if (x === null || typeof x !== 'object' || x === NIL || x === UNSPEC || x === EOF) return x;
    if (Sym.has(x)) { const n = dataSlot(x, 'name'); return typeof n === 'string' ? new Sym(n.slice(0, limit)) : opaque; }
    if (Char.has(x)) { const c = dataSlot(x, 'code'); return typeof c === 'number' ? new Char(c) : opaque; }
    if (copies.has(x)) return copies.get(x)!;
    if (Pair.has(x)) {
      const pair = new Pair(false, false); copies.set(x, pair);
      pair.car = copy(dataSlot(x, 'car'), depth + 1); pair.cdr = copy(dataSlot(x, 'cdr'), depth + 1); return pair;
    }
    if (debugVector(x)) {
      const xs: SchemeValue[] = []; copies.set(x, xs);
      for (let i = 0; i < x.length && left > 0; i++) xs.push(copy(dataSlot(x, i), depth + 1));
      if (xs.length < x.length) xs.push(intern('…'));
      return xs;
    }
    return opaque;
  }
  if (typeof value === 'function') return `#<procedure ${debugProcName(value)}>`.slice(0, limit);
  const record = value && typeof value === 'object' && debugRecords.get(value);
  if (inspectorGetter(value)) return '#<getter>'.slice(0, limit);
  if (record) return `#<record ${record.name.slice(0, limit)}>`.slice(0, limit);
  return writePreview(copy(value, 0), limit);
}

/* ---------- equality ---------- */
function eqv(a: SchemeValue, b: SchemeValue) { return a === b || (a instanceof Char && b instanceof Char && a.code === b.code) || (typeof a === 'number' && typeof b === 'number' && (a === b || (a !== a && b !== b))); }
function equal(a: SchemeValue, b: SchemeValue): boolean {
  if (eqv(a, b)) return true;
  if (!structural(a) || !structural(b)) return false;
  // Compare unfoldings, not graph topology: one cell may match several cells in
  // the other graph. Merge equivalent nodes as we go so even cyclic comparisons end.
  const parents = new Map<object, object>();
  const root = (v: object) => {
    let p: object | undefined;
    while ((p = parents.get(v)) !== undefined) {
      const gp = parents.get(p);
      if (gp === undefined) return p;
      parents.set(v, gp); v = gp;
    }
    return v;
  };
  const work: SchemeValue[] = [a, b];
  while (work.length) {
    const y = work.pop(), x = work.pop();
    if (eqv(x, y)) continue;
    if (!structural(x) || !structural(y)) return false;
    const p = root(x), q = root(y);
    if (p === q) continue;
    parents.set(p, q);
    if (x instanceof Pair && y instanceof Pair) work.push(x.cdr, y.cdr, x.car, y.car);
    else {
      let xs: SchemeValue[], ys: SchemeValue[];
      if (Array.isArray(x) && Array.isArray(y)) { xs = x; ys = y; }
      else if (x instanceof Record && y instanceof Record && x.type === y.type) { xs = x.fields; ys = y.fields; }
      else return false;
      if (xs.length !== ys.length) return false;
      for (let i = xs.length - 1; i >= 0; i--) work.push(xs[i], ys[i]);
    }
  }
  return true;
}
function structural(v: SchemeValue): v is Pair | SchemeValue[] | Record { return v instanceof Pair || Array.isArray(v) || v instanceof Record; }

/* ---------- global environment ---------- */
const globals = new Map<string, Box>();           // name -> Box
const macros = new Map<string, SchMacro>();            // name -> { kind: 'rules'|'proc', ... }
// Host accessors can expose a read of their backing state, separate from their runtime getter.
const bindingReaders = new WeakMap<SchemeBox, { get: PropertyDescriptor['get']; peek: () => SchemeBindingSnapshot | undefined }>();
function defineBindingValue(box: SchemeBox, desc: PropertyDescriptor, peek?: () => SchemeBindingSnapshot | undefined) {
  Object.defineProperty(box, 'value', desc);
  if (peek) bindingReaders.set(box, { get: desc.get, peek });
  else bindingReaders.delete(box);
}
function aproposBindingSlot(box: SchemeBox | undefined): PropertyDescriptor | undefined {
  if (!Box.has(box)) return;
  const slot = Object.getOwnPropertyDescriptor(box, 'value');
  if (!slot?.get) return slot;
  const reader = bindingReaders.get(box);
  return reader?.get === slot.get ? reader.peek() ?? slot : slot;
}
function gbox(name: string) { let b = globals.get(name); if (!b) { b = new Box(name, undefined); globals.set(name, b); } return b; }
function gref(name: string) { const b = globals.get(name); if (!b || b.value === undefined) throw new SchemeError('unbound-variable', `Unbound variable: ${name}`); return b.value; }
function gset(name: string, v: SchemeValue) { gbox(name).value = v; return v; }
function gdef(name: string, v: SchemeValue) { gbox(name).value = v; return v; }
function isBound(name: string) { const b = globals.get(name); return !!b && b.value !== undefined; }

/* ---------- procedures ---------- */
/* A Scheme procedure is a JS function taking an array of arguments. Tail calls return a TailCall
   that the caller's trampoline runs. Metadata lives on the function object. */
/* Watchdog: a runaway loop signals an error instead of freezing the page. The loops count steps
   (tail calls and do iterations); every 2^18 steps the clock is read, and after watchdog.limitMs
   since the last watchdog.reset() (each command, timer and evaluation starts one) the step throws. */
let tickN = 0, stepT0 = 0;
/* In generator mode the clock is read every 2^12 steps: a background thread's slice is 5 ms (R4.40). */
let TICK_MASK = GEN ? 0xFFF : 0x3FFFF;
const watchdog = { limitMs: 8000, reset() { tickN = 0; stepT0 = 0; } };
/* Returns true when the running thread's time slice is over (generator mode; the caller yields). A
   thread past its deadline (R14.13, runnable time, kept by the scheduler) gets the timeout
   condition, and one second more to unwind before it is signalled again. */
function tick() {
  if ((++tickN & TICK_MASK) !== 0) return false;
  return pollEvaluator();
}
function liveTick() { return (++tickN & 0xFFF) === 0 && pollEvaluator(); }
function pollEvaluator() {
  checkInterrupt();
  const now = performance.now();
  if (now >= TS.deadlineAt) { TS.deadlineAt = now + 1000; throw new SchemeError('timeout', 'Timed out: the command passed its deadline', []); }
  if (!stepT0) stepT0 = now;
  if (now - stepT0 > watchdog.limitMs) { stepT0 = 0; throw new SchemeError('scheme-interrupt', `Interrupted: evaluation ran for more than ${Math.round(watchdog.limitMs / 1000)} s`, []); }
  return now >= TS.sliceEnd;
}

/* ---------- the shadow stack ---------- */
/* ST holds the active applications of compound procedures: the procedure, its call location,
   and its lexical frame. SP is the next free slot; slot 0 is unused.
   A compound procedure pushes itself on entry and
   pops itself when its body returns, so a tail call it makes (run by its caller's trampoline after
   the pop) replaces it. Call sites only note the callee and their location in SITEPROC and SITE,
   so a call to a primitive costs two stores; a backtrace's innermost entry is the primitive (or the
   procedure not yet entered) the innermost frame last called, if any. Points that raise an error
   outside any call clear SITEPROC so that entry is not shown. Catch sites (callProc, evalForm, guard,
   call/ec, restarts) restore SP after a throw, once a snapshot is attached to the condition. Going
   past MAX_DEPTH signals recursion-depth, with DEPTH_SLACK more entries for its handlers. */
let MAX_DEPTH = 10000;
const DEPTH_SLACK = 2000;
let depthLimit = MAX_DEPTH, sp = 1, site: SrcLoc | null = null, siteProc: SchemeValue = null;
interface ShadowSlot { proc: SchemeValue; loc: SrcLoc | null; frame: SchFrame | null; scratchSize: number }
class ShadowStack {
  readonly slots: ShadowSlot[] = [];
  sp = 1;
}
// Neither the slots nor the saved depth (which selects the frames a snapshot publishes)
// belongs on the thread handle. Only a thread switch needs the map.
const savedStacks = new WeakMap<ThreadState, ShadowStack>();
let stack = new ShadowStack(), ST = stack.slots;
function shadowSlot(t: number): ShadowSlot {
  return ST[t] ??= { proc: null, loc: null, frame: null, scratchSize: 0 };
}
function setMaxDepth(n: number) { MAX_DEPTH = n; depthLimit = n; }
function resetStack() {
  for (let k = 1; k < sp; k++) releaseFrame(ST[k]);
  sp = 1; depthLimit = MAX_DEPTH; site = null; siteProc = null;
}
/* A thread's evaluator state (generator mode, R4.38-R4.40): its shadow stack, handlers, restarts and
   dynamic bindings (dyn holds parameter, outer value, own value per binding), the end of its time
   slice and its deadline (absolute, performance.now() terms; the scheduler sets both), whether the
   debugger may hold it, and a slot for the scheduler's own data. Each thread grows its own stack. */
interface ThreadState extends SchemeThreadState {
  name: string | null; site: SrcLoc | null; siteProc: SchemeValue; depthLimit: number;
  handlers: SchHandler | null; restarts: SchRestartLink | null; dyn: SchemeValue[]; sliceEnd: number; deadlineAt: number; canSuspend: boolean; data: unknown;
  syncDepth: number;
  liveStack: unknown[]; callSerial: number; level: number;
  // Handlers can turn a command interrupt into a jump to a guard, restart, or call/ec.
  handlingCommandQuit?: boolean;
}
class ThreadState {
  constructor(name?: string | null) {
    this.name = name || null; this.site = null; this.siteProc = null; this.depthLimit = MAX_DEPTH;
    this.handlers = null; this.restarts = null; this.dyn = []; this.sliceEnd = Infinity; this.deadlineAt = Infinity; this.canSuspend = false; this.data = null;
    this.syncDepth = 0;
    this.liveStack = []; this.callSerial = 0; this.level = 0; this.unwinding = false;
  }
}
let TS = new ThreadState('main');
/* Make TS the running thread: the current state is saved into the state that was running, which is
   returned. Parameter bindings are undone and redone so each thread sees its own. */
function switchTo(ts: ThreadState) {
  const prev = TS;
  if (ts === prev) return prev;
  stack.sp = sp; savedStacks.set(prev, stack);
  prev.site = site; prev.siteProc = siteProc; prev.depthLimit = depthLimit; prev.handlers = handlers; prev.restarts = restarts;
  const pd = prev.dyn;
  for (let i = pd.length - 3; i >= 0; i -= 3) { const p = pd[i] as Param; pd[i + 2] = p.value; p.value = pd[i + 1]; }
  if (hooks.threadSwitch) hooks.threadSwitch(prev, ts);
  stack = savedStacks.get(ts) ?? new ShadowStack(); ST = stack.slots; sp = stack.sp;
  TS = ts; site = ts.site; siteProc = ts.siteProc; depthLimit = ts.depthLimit; handlers = ts.handlers; restarts = ts.restarts;
  const d = ts.dyn;
  for (let i = 0; i < d.length; i += 3) { const p = d[i] as Param; d[i + 1] = p.value; p.value = d[i + 2]; }
  return prev;
}
/* Once observed, this application owns its actual lexical frame permanently. In particular,
   debugger writes must reach the running body, and its next invocation must not overwrite it. */
function releaseFrame(e: ShadowSlot) {
  if (e.scratchSize) { e.frame!.length = e.scratchSize; e.scratchSize = 0; }
}
function snapshot(): SchSnapshot {
  const raw: unknown[] = [];
  for (let k = 1; k < sp; k++) {
    const e = ST[k]; releaseFrame(e); raw.push(e.proc, e.loc, e.frame);
  }
  return { raw, site, proc: siteProc };
}
/* The entries of a snapshot, innermost first: { proc, frame, loc }. */
function frames(snap: SchSnapshot) {
  const out: SchFrameInfo[] = [], raw = snap.raw;
  const n = raw.length / 3, p = snap.proc;
  if (p && (n === 0 || raw[(n - 1) * 3] !== p)) out.push({ proc: p, frame: null, loc: snap.site ? snap.site.plain() : null });
  for (let k = n - 1; k >= 0; k--) { const l = raw[k * 3 + 1] as SrcLoc | null; out.push({ proc: raw[k * 3] as SchemeValue, frame: raw[k * 3 + 2] as SchFrame | null, loc: l ? l.plain() : null }); }
  return out;
}
function backtrace() { return frames(snapshot()); }
function rememberConditionStack(e: SchemeError | Raise) {
  const data = conditionData.get(e);
  if (data && !data.shadow) data.shadow = snapshot();
}
function conditionBacktrace(e: unknown) { const s = conditionData.get(e as object)?.shadow; return s ? frames(s) : null; }
function depthExceeded() {
  const e = new SchemeError('recursion-depth', 'Recursion too deep', []);
  if (depthLimit > MAX_DEPTH) throw e;
  depthLimit = MAX_DEPTH + DEPTH_SLACK;
  try { return signal(e, false); } finally { depthLimit = MAX_DEPTH; }
}
/* JavaScript throws a RangeError for a length, count, radix or code point it cannot use, and also when
   its stack runs out. The former is a condition like any other; the latter is left as it is. */
const hostCondition = (e: any) => e instanceof RangeError && !e.message.includes('call stack') ? new SchemeError('range-error', e.message, []) : e; // any: whatever was thrown
/* What every catch site does with an exception passing through: a condition no handler has seen yet
   goes to the handlers now (before anything unwinds further), the stack is snapshotted onto it, and
   the stack pointer goes back to S. */
function unwound(e: unknown, s: number): never {
  e = hostCondition(e);
  if (e instanceof SchemeError) {
    if (handlers === null) e.signalled = false;   // past every handler: if it is thrown again, they see it afresh
    else if (!e.signalled) signal(e, false);
    rememberConditionStack(e);
  } else if (e instanceof Raise) rememberConditionStack(e);
  sp = s;
  throw e;
}
/* Apply F to ARGS from JS (or from a primitive): the callee is noted as called from the current
   site (a procedure map applies shows the (map ...) call as its caller). */
function callProc(f: SchemeValue, args: SchemeValue[]): SchemeValue {
  if (typeof f !== 'function') {
    if (f instanceof Param) { if (args.length) { f.value = f.converter ? callProc(f.converter, [args[0]]) : args[0]; return UNSPEC; } return f.value; }
    if (f instanceof Sym && isBound(f.name) && typeof gref(f.name) === 'function') return callProc(gref(f.name), args);
    throw new SchemeError('wrong-type-argument', `Not a procedure: ${writeIrritant(f)}`, [f]);
  }
  const s = sp, l = s === 1 ? null : site, lp = siteProc;   // from the top level, no call site
  try {
    if (SHADOW) { site = l; siteProc = f; }
    let r = f(args);
    while (r instanceof TailCall) {
      tick(); const h = r.f;
      if (SHADOW) { site = r.loc || l; siteProc = h; }
      r = typeof h === 'function' ? h(r.args) : callProc(h, r.args);
    }
    if (SHADOW) { site = l; siteProc = lp; }
    return r;
  } catch (e) { return unwound(e, s); }
}
/* A call site's application of F, compiled per site with its source location LOC. */
function makeCall(loc: SrcLoc | null): (f: SchemeValue, args: SchemeValue[]) => SchemeValue {
  if (!SHADOW) return (f, args) => {
    if (typeof f !== 'function') return callProc(f, args);
    if (handlers !== null) return callGuarded(f as SchemeProcedure, args, loc);
    let r = f(args);
    while (r instanceof TailCall) { tick(); r = typeof r.f === 'function' ? r.f(r.args) : callProc(r.f, r.args); }
    return r;
  };
  return (f, args) => {
    if (typeof f !== 'function') return callProc(f, args);
    if (handlers !== null) return callGuarded(f as SchemeProcedure, args, loc);
    site = loc; siteProc = f;
    let r = f(args);
    while (r instanceof TailCall) { tick(); const h = r.f; site = r.loc; siteProc = h; r = typeof h === 'function' ? h(r.args) : callProc(h, r.args); }
    return r;
  };
}
/* The same while a handler is installed: errors thrown below reach the handlers here. */
function callGuarded(f: SchemeProcedure, args: SchemeValue[], loc: SrcLoc | null) {
  const s = sp;
  try {
    if (SHADOW) { site = loc; siteProc = f; }
    let r = f(args);
    while (r instanceof TailCall) {
      tick(); const h = r.f;
      if (SHADOW) { site = r.loc; siteProc = h; }
      r = typeof h === 'function' ? h(r.args) : callProc(h, r.args);
    }
    return r;
  } catch (e) { return unwound(e, s); }
}
function arity<F extends SchemeProcedure>(f: F, n: number, rest?: boolean) { f.arity = n; f.rest = !!rest; return f; }
function named<F extends SchemeProcedure>(f: F, name: string) { if (!f.procName) f.procName = name; return f; }
// Register names at binding, not at every anonymous lambda allocation. Layout never reads f.procName.
function bindName(f: SchemeProcedure, name: string) {
  if (!f.procName) { f.procName = name; debugNames.set(f, name); }
  return f;
}

/* ---------- the compiler ---------- */
/* Scope: compile-time description of a lambda frame: names (Sym or Alias) -> slot index.
   Runtime frames are arrays: frame[0] is the parent frame, slots start at 1. */
/* While scanClosure runs, SCAN collects every scope the compile creates, every variable reference
   or assignment with its resolution, and every macro use (pool.ts ships closures with it). */
let scan: SchScan | null = null;
interface Scope { parent: Scope | null; level: number; names: Map<SchemeValue, number>; macros: Map<SchemeValue, SchMacro> | null; size: number }
class Scope {
  // A child frame, promise or first-class environment can keep this lexical frame after return.
  frameMayEscape = false;
  // A syntax-rules macro finds its names here whenever it is used: it keeps this scope, but no frame.
  hasRules = false;
  // The names bound before in the same frame (see letStar and stepScope), and the scope that counts the slots of the frame.
  before: Scope | null = null;
  whole: Scope = this;
  // The one frame whose names these are (see frameView).
  frame: SchFrame | null = null;
  constructor(parent: Scope | null, names: Iterable<SchemeValue>) {
    this.parent = parent; if (parent) parent.frameMayEscape = true;
    this.level = parent ? parent.level + 1 : 1; this.names = new Map(); this.macros = null;
    let k = 1; for (const n of names) this.names.set(checkId(n), k++); this.size = k; if (scan) scan.scopes.add(this);
  }
  /* Bind NAME, also where it was a macro. A frame that exists already grows alone, not with every call. */
  add(name: SchemeValue) {
    checkId(name);
    const { frame, whole } = this, k = frame ? Math.max(frame.length, whole.size) : whole.size++;
    if (frame) frame.length = k + 1;
    this.macros?.delete(name); this.names.set(name, k);
    return k;
  }
  /* What NAME is in this frame, the newest of its bindings: a slot or a macro. */
  own(name: SchemeValue): number | SchMacro | undefined {
    for (let v: Scope | null = this; v; v = v.before) { const b = v.macros?.get(name) ?? v.names.get(name); if (b !== undefined) return b; }
  }
}
/* What an environment defines while the program runs is a name of that one frame, not of the procedure. So code evaluated in
   an environment gets a copy of SCOPE for FRAME, the same one for all environments with these two. Made only when it is
   used: a stop of the debugger need not look at every scope around it. */
const frameViews = new WeakMap<SchFrame, Map<Scope, Scope>>();
function frameView(scope: Scope, frame: SchFrame | null): Scope {
  if (!frame || scope.frame === frame) return scope;
  let views = frameViews.get(frame);
  if (!views) frameViews.set(frame, views = new Map());
  let at = views.get(scope);
  if (at) return at;
  const before = scope.before && frameView(scope.before, frame);
  // The macros of an earlier part can have asked for this one (see below).
  if (at = views.get(scope)) return at;
  const outer = frame[0] as SchFrame | null, parent = scope.parent && frameView(scope.parent, outer);
  // Nothing was bound since the last stop: this is still what that stop shows.
  if (before && before.parent === parent && !scope.names.size && !scope.macros) { views.set(scope, before); return before; }
  views.set(scope, at = new Scope(parent, []));
  at.names = new Map(scope.names); at.before = before; at.whole = scope.whole; at.frame = frame;
  // A macro of this frame sees what is defined in the frame.
  if (scope.macros) at.macros = new Map(Array.from(scope.macros, ([id, m]) => [id, m.kind === 'rules' && m.scope
    ? { ...m, scope: frameView(m.scope, m.scope.level === scope.level ? frame : outer) } : m]));
  return at;
}
/* What ID is in SCOPE. AT is the whole scope of its frame, one of the parents of SCOPE, not the earlier part that has the name. */
function lookup(scope: Scope | null, id: SchemeValue): SchLookup | null {
  let depth = 0;
  for (let s = scope; s; s = s.parent, depth++) {
    const b = s.own(id);
    if (b !== undefined) return typeof b === 'number' ? { depth, index: b, at: s } : { macro: b, at: s };
  }
  if (id instanceof Alias && !id.top && id.binding) {
    // Not rebound by its template. Address the definition's slot from the *use* frame.
    // A replayed live body has new Scope objects but exactly the same lexical levels/slots.
    const r = id.binding;
    if (r.macro) return r;
    const depth = scope!.level - r.at.level;
    let at = scope!;
    for (let d = 0; d < depth; d++) at = at.parent!;
    return { at, depth, index: r.index };
  }
  return null;
}
/* The slots and initializers of a let*, all in one frame. A lambda in an initializer is compiled for calls that can wait
   only when it is first called so, and an environment is asked later still: once an initializer may have kept the scope,
   the names that follow go to a new scope of the same frame. FIRST counts the slots, INNER sees all the names. */
function letStar<N>(form: SchemeValue, scope: Scope | null, compile: (init: SchemeValue, at: Scope) => N) {
  const first = new Scope(scope, []);
  let inner = first;
  const steps = arr(form).map((b): [number, N] => {
    const [id, init] = b instanceof Pair ? [b.car, b.cdr === NIL ? false : (b.cdr as Pair).car] : [b, false], node = compile(init, inner);
    if (inner.frameMayEscape || inner.hasRules) { const before = inner; inner = new Scope(scope, []); inner.before = before; inner.whole = first; }
    return [inner.add(id), node];
  });
  return { first, inner, steps };
}
const baseName = <T extends SchemeValue>(id: T): Exclude<T, Alias> | Sym => id instanceof Alias ? baseName(id.sym) : id as Exclude<T, Alias>;
function strip(x: SchemeValue): SchemeValue {
  if (x instanceof Alias) return strip(x.sym);
  if (x instanceof Pair) { const out: SchemeValue[] = []; let c: SchemeValue = x; while (c instanceof Pair) { out.push(strip(c.car)); c = c.cdr; } return listOf(out, strip(c)); }
  if (Array.isArray(x)) return allocatedVector(Array.from(x, strip));
  return x;
}
function isId(x: SchemeValue): x is SchId { return x instanceof Sym || x instanceof Alias; }
function checkId(x: SchemeValue) { if (!isId(x)) throw new SchemeError('syntax-error', 'Expected a variable name, got ' + write(strip(x))); return x; }
function auxiliary(id: SchemeValue, scope: Scope | null, keyword: Sym) {
  return isId(id) && globalId(id) === keyword && !lookup(scope, id);
}
// A template vector is syntax until it reaches expression position. Other macros
// may still match its identifiers before then. Share the datum with live replays.
const vectorData = new WeakMap<SchemeValue[], SchemeValue[] | null>();
function syntaxVector(v: SchemeValue[]) { vectorData.set(v, null); return v; }
function constantValue(x: SchemeValue) {
  if (x === NIL) throw new SchemeError('syntax-error', 'Empty combination ()');
  if (Array.isArray(x)) {
    const data = vectorData.get(x);
    if (data === null) { const v = x.map(strip); vectorData.set(x, v); return v; }
    if (data !== undefined) return data;
  }
  return x;
}
// Ordinary globals share the interned name. A definition introduced at top level
// belongs to its expansion instead; keep it off the public variable and macro tables.
function globalId(id: SchId): SchId {
  while (id instanceof Alias && !id.top) id = id.sym;
  return id;
}
function variableBox(id: SchemeValue): Box {
  const key = globalId(id as SchId);
  if (!(key instanceof Alias)) return gbox(key.name);
  if (key.top instanceof Box) return key.top;
  throw new SchemeError('syntax-error', 'Macro used as a variable: ' + key.name);
}
function sameIdentifier(p: SchId, def: Scope | null, f: SchId, use: Scope | null) {
  const a = lookup(def, p), b = lookup(use, f);
  if (!a || !b) return a === b && globalId(p) === globalId(f);
  return a.macro || b.macro ? a.macro === b.macro : a.at.whole === b.at.whole && a.index === b.index;
}
function special(scope: Scope | null, head: SchemeValue) {
  // Returns the special-form name if HEAD is an unshadowed special form, else null.
  if (!isId(head)) return null;
  if (lookup(scope, head)) return null;
  const b = globalId(head);
  return b instanceof Sym && SPECIAL.has(b) ? b.name : null;
}
function macroFor(scope: Scope | null, head: SchemeValue): SchMacro | null {
  if (!isId(head)) return null;
  const r = lookup(scope, head);
  if (r) return r.macro || null;
  const b = globalId(head);
  return b instanceof Alias ? (b.top instanceof Box ? null : b.top!) : macros.get(b.name) || null;
}
function expandMacro(m: SchMacro, form: Pair, scope: Scope | null) {
  if (m.kind === 'proc') return callProc(m.proc, arr(form.cdr));
  return expandRules(m, form, scope);
}

/* syntax-rules matching with ellipsis and literals; template identifiers that are not pattern
   variables become Aliases that resolve in the macro's definition scope. */
function expandRules(m: SchRulesMacro, form: Pair, useScope: Scope | null) {
  for (const [pattern, template, repeats] of m.rules) {
    const b: SchBindings = new Map();
    if (match((pattern as Pair).cdr, form.cdr, b, m, repeats, useScope)) {
      return instantiate(template, b, new Map(), m, repeats);
    }
  }
  throw new SchemeError('syntax-error', 'No matching syntax rule for ' + write(strip(form)));
}
function isEllipsis(x: SchemeValue, m: SchRulesMacro) {
  // An explicit marker is a declaration in this transformer, just like a literal:
  // a caller-supplied marker and an introduced identifier can have the same spelling.
  return !m.literals.has(x) && (m.marker ? x === m.marker : isId(x) && baseName(x) === S['...']);
}
function match(p: SchemeValue, f: SchemeValue, b: SchBindings, m: SchRulesMacro, repeats: SchRepeats | undefined, useScope: Scope | null): boolean {
  if (isId(p)) {
    if (m.literals.has(p)) return isId(f) && sameIdentifier(p, m.scope, f, useScope);
    if (baseName(p) === S._) return true;
    b.set(p, f); return true;
  }
  if (p instanceof Pair) {
    if (p.cdr instanceof Pair && isEllipsis(p.cdr.car, m)) {
      const after = p.cdr.cdr;
      let n = 0;
      for (let c = f; c instanceof Pair; c = c.cdr) n++;
      for (let c = after; c instanceof Pair; c = c.cdr) n--;
      if (n < 0) return false;
      const vars = repeats!.get(p.car)!;
      const seqs = vars.map(v => { const seq = new SchEllipsis(); b.set(v, seq); return seq; });
      const row: SchBindings = new Map();
      while (n-- > 0) {
        const c = f as Pair;
        if (!match(p.car, c.car, row, m, repeats, useScope)) return false;
        for (let i = 0; i < vars.length; i++) seqs[i].items.push(row.get(vars[i]));
        f = c.cdr;
      }
      return match(after, f, b, m, repeats, useScope);
    }
    if (!(f instanceof Pair)) return false;
    return match(p.car, f.car, b, m, repeats, useScope) && match(p.cdr, f.cdr, b, m, repeats, useScope);
  }
  if (p === NIL) return f === NIL;
  if (Array.isArray(p)) return Array.isArray(f) && match(listOf(p), listOf(f), b, m, repeats, useScope);
  return equal(p, f);
}
let aliasCounter = 0;
function instantiate(t: SchemeValue, b: SchBindings, renames: Map<SchId, Alias>, m: SchRulesMacro, repeats: SchRepeats | undefined, ellipses = true): SchemeValue {
  if (isId(t)) {
    if (b.has(t)) { const v = b.get(t); if (v instanceof SchEllipsis) throw new SchemeError('syntax-error', 'Pattern variable used without ellipsis: ' + t.name); return v; }
    let a = renames.get(t);
    if (!a) { a = new Alias(t, m.scope, ++aliasCounter); renames.set(t, a); }
    return a;
  }
  if (t instanceof Pair) {
    if (ellipses && isEllipsis(t.car, m) && t.cdr instanceof Pair) return instantiate(t.cdr.car, b, renames, m, repeats, false);
    if (ellipses && t.cdr instanceof Pair && isEllipsis(t.cdr.car, m)) {
      const active: [SchId, SchEllipsis][] = [];
      let n = 0;
      for (const v of repeats?.get(t.car) ?? []) {
        const seq = b.get(v);
        if (seq instanceof SchEllipsis) { active.push([v, seq]); n = seq.items.length; }
      }
      if (active.some(([, seq]) => seq.items.length !== n)) throw new SchemeError('syntax-error', 'Sequences of different lengths under one ellipsis: ' + active.map(([v, seq]) => `${v.name} has ${seq.items.length}`).join(', '));
      if (!active.length) throw new SchemeError('syntax-error', 'Ellipsis without a sequence variable in template');
      const out: SchemeValue[] = [];
      // Only advance sequences used here. Inner repetitions restore their bindings
      // before returning; the fixed bindings never move.
      for (let i = 0; i < n; i++) {
        for (const [v, seq] of active) b.set(v, seq.items[i]);
        out.push(instantiate(t.car, b, renames, m, repeats));
      }
      for (const [v, seq] of active) b.set(v, seq);
      let rest = t.cdr.cdr;
      while (rest instanceof Pair && isEllipsis(rest.car, m)) rest = rest.cdr;
      return listOf(out, instantiate(rest, b, renames, m, repeats));
    }
    return new Pair(instantiate(t.car, b, renames, m, repeats, ellipses), instantiate(t.cdr, b, renames, m, repeats, ellipses));
  }
  if (Array.isArray(t)) return syntaxVector(arr(instantiate(listOf(t), b, renames, m, repeats, ellipses)));
  return t;
}
// Index each repeated operand (not its enclosing pair: vectors are viewed as lists).
// Template entries only need identifiers that the pattern actually binds in a sequence.
function prepareRule(pattern: SchemeValue, template: SchemeValue, m: SchRulesMacro): SchRule {
  let repeats: SchRepeats | undefined, sequenceVars: Set<SchId> | undefined;
  function visit(x: SchemeValue, inTemplate: boolean, collect?: Set<SchId>, ellipses = true) {
    while (x instanceof Pair) {
      const item = x.car;
      x = x.cdr;
      if (inTemplate && ellipses && isEllipsis(item, m) && x instanceof Pair) {
        visit(x.car, true, collect, false); return;
      }
      if (ellipses && x instanceof Pair && isEllipsis(x.car, m)) {
        const vars = new Set<SchId>();
        visit(item, inTemplate, vars);
        (repeats ??= new Map()).set(item, [...vars]);
        for (const v of vars) {
          collect?.add(v);
          if (!inTemplate) (sequenceVars ??= new Set()).add(v);
        }
        x = x.cdr;
        if (inTemplate) while (x instanceof Pair && isEllipsis(x.car, m)) x = x.cdr;
      } else visit(item, inTemplate, collect, ellipses);
    }
    if (Array.isArray(x)) visit(listOf(x), inTemplate, collect, ellipses);
    else if (collect && isId(x)) {
      const variable = inTemplate ? sequenceVars?.has(x) : !m.literals.has(x) && baseName(x) !== S._ && !isEllipsis(x, m);
      if (variable) collect.add(x);
    }
  }
  visit((pattern as Pair).cdr, false);
  if (sequenceVars) visit(template, true);
  return [pattern, template, repeats];
}
function parseRules(spec: SchemeValue, scope: Scope | null): SchRulesMacro {
  // spec: (syntax-rules [marker] (literals...) (pattern template)...)
  const parts = arr(spec);
  if (!(isId(parts[0]) && baseName(parts[0]) === S['syntax-rules'])) throw new SchemeError('syntax-error', 'define-syntax expects syntax-rules');
  const marker = isId(parts[1]) ? parts[1] : undefined, i = marker ? 2 : 1;
  const m: SchRulesMacro = { kind: 'rules', marker, literals: new Set(arr(parts[i])), rules: [], scope };
  if (scope) scope.hasRules = true;
  for (let j = i + 1; j < parts.length; j++) {
    const [pattern, template] = arr(parts[j]);
    m.rules.push(prepareRule(pattern, template, m));
  }
  return m;
}

const SPECIAL = new Set([S.quote, S.quasiquote, S.lambda, S.define, S['set!'], S.if, S.begin, S.let, S['let*'], S.letrec, S['letrec*'], S.cond, S.case,
  S.and, S.or, S.when, S.unless, S.do, S['define-syntax'], S['define-macro'], S.parameterize, S.guard, S['define-record-type'], S['let-values'],
  S.receive, S.assert, S.delay, S['case-lambda'], S['named-lambda'], S['define-values'], S['let-syntax'], S['letrec-syntax'], S['the-environment'], S.include, S['include-ci'], intern('break')]);

/* Lazy debug compilation reuses the original compile-time decisions. In particular, stepping an
   installed procedure cannot rerun a procedural macro or expand it under a new macro binding.
   The recipe is shared by instances of the same lambda template, not allocated at invocation. */
interface SchExpansion { form: SchemeValue; definition?: string }
interface LiveRecipe {
  expanded?: WeakMap<Pair, SchExpansion>;
  literals?: WeakMap<Pair, SchemeValue>;
  types?: WeakMap<Pair, RecordType>;
  included?: WeakMap<Pair, SchemeValue>;
  localMacros?: WeakMap<Pair, SchMacro>;
}
interface LivePass { recipe: LiveRecipe; replay: boolean; cooperative: boolean; instrument: boolean; sawBreak?: boolean }
interface LiveBody {
  forms: SchemeValue; params: SchemeValue[]; recipe: LiveRecipe; sawBreak?: boolean;
  plain?: LiveCode; stepped?: LiveCode;
}
interface LiveCode { run: SchGNode; scope: Scope }
const liveBodies = new WeakMap<Scope, LiveBody>();
let livePass: LivePass | null = null;
function withLivePass<T>(pass: LivePass, run: () => T): T {
  const prev = livePass; livePass = pass;
  try { return run(); } finally { livePass = prev; }
}
function compiledExpansion(x: Pair, scope: Scope | null): SchExpansion | undefined {
  let entry: SchExpansion | undefined;
  if (livePass?.replay) entry = livePass.recipe.expanded?.get(x);
  else {
    const m = macroFor(scope, x.car);
    if (!m) return undefined;
    if (scan) scan.macros.push([x.car, lookup(scope, x.car)]);
    const outer = compiling; if (x instanceof ReadPair) compiling = x;
    const exp = expandMacro(m, x, scope);
    compiling = outer;
    if (exp instanceof Pair && !(exp instanceof ReadPair) && !expandedLocations.has(exp)) {
      const l = pairLocation(x); if (l) expandedLocations.set(exp, l);
    }
    entry = { form: exp, definition: definitionKind(exp, scope) };
    if (livePass) (livePass.recipe.expanded ??= new WeakMap()).set(x, entry);
  }
  // A lone expansion (outside a body prefix) can also introduce a binding.
  if (entry?.definition) declareForm(entry.form as Pair, scope, entry.definition);
  return entry;
}
function compiledQuote(x: Pair, form: SchemeValue) {
  const recipe = livePass?.recipe;
  if (livePass?.replay && recipe?.literals?.has(x)) return recipe.literals.get(x);
  const value = strip(form);
  if (recipe && isObjKey(value)) (recipe.literals ??= new WeakMap()).set(x, value);
  return value;
}
function compiledRecord(x: Pair, name: string, fields: string[]) {
  const recipe = livePass?.recipe, prev = livePass?.replay ? recipe?.types?.get(x) : undefined;
  if (prev) return prev;
  const type = new RecordType(name, fields); type.src = strip(x);
  debugRecordTypes.set(type, fields);
  if (recipe) (recipe.types ??= new WeakMap()).set(x, type);
  return type;
}
function compiledInclude(x: Pair, paths: SchemeValue[], foldCase: boolean) {
  const recipe = livePass?.recipe;
  if (livePass?.replay && recipe?.included?.has(x)) return recipe.included.get(x);
  const forms = [], form = compiling;
  for (const f of paths) {
    const file = str(strip(f), foldCase ? 'include-ci' : 'include'), text = readFileText(file);
    compiling = null;   // an error in TEXT tells its own place
    forms.push(...readAll(text, file, foldCase));
    compiling = form;
  }
  const body = listOf(forms);
  if (recipe) (recipe.included ??= new WeakMap()).set(x, body);
  return body;
}
function installMacro(x: Pair, scope: Scope | null, id: SchemeValue, m: SchMacro) {
  if (!isId(id)) throw new SchemeError('syntax-error', 'Expected a macro name');
  if (scope) {
    (scope.macros ??= new Map()).set(id, m);
    if (livePass) (livePass.recipe.localMacros ??= new WeakMap()).set(x, m);
  } else {
    m.loc = sourceLocation(x) ?? undefined;
    m.src = strip(x);
    if (id instanceof Alias) id.top = m; else macros.set(id.name, m);
  }
}
function replayMacro(x: Pair, scope: Scope | null, id: SchemeValue): boolean {
  if (!livePass?.replay) return false;
  const m = scope && livePass.recipe.localMacros?.get(x);
  if (m) { (scope!.macros ??= new Map()).set(id, m.kind === 'rules' ? { ...m, scope } : m); scope!.hasRules = true; }
  return true;
}

/* The frame for code that runs while SCOPE compiles. The body has none yet, but an environment it is evaluated in does. */
function compileFrame(scope: Scope | null): SchFrame | null {
  if (!scope || scope.frame) return scope && scope.frame;
  const outer = compileFrame(scope.parent);
  return outer && [outer];
}
/* The procedure of a macro from its expression, which runs while the body around it compiles. What the expression defines is
   in a frame of its own: a live replay does not compile it again, and must find the same slots. */
function transformer(scope: Scope | null, run: (own: Scope | null, frame: SchFrame | null) => SchemeValue): SchProcMacro {
  return { kind: 'proc', proc: run(scope && new Scope(scope, []), scope && [compileFrame(scope)]) };
}

const K = (v: SchemeValue): SchNode => () => v;
function body(forms: SchemeValue, scope: Scope | null, tail: boolean): SchNode {
  return compileBody(forms, scope, tail, comp, sequence);
}
function sequence(compiled: SchNode[]): SchNode {
  if (!compiled.length) return K(UNSPEC);
  if (compiled.length === 1) return compiled[0];
  const n = compiled.length - 1;
  return env => { for (let i = 0; i < n; i++) compiled[i](env); return compiled[n](env); };
}
// Reserve slots before compiling initializers, including private top-level bindings
// in a generated begin. Public top-level definitions already share their global boxes.
function declareVariable(scope: Scope | null, id: SchemeValue) {
  if (!isId(id)) return;
  if (scope) { if (scope.own(id) === undefined) scope.add(id); }
  else if (id instanceof Alias) id.top ??= new Box(id.name, undefined);
}
const preparedRules = new WeakMap<Pair, SchRulesMacro>();
function definedRules(form: Pair, spec: Pair, scope: Scope | null) {
  const m = preparedRules.get(form);
  if (m && m.scope === scope) { preparedRules.delete(form); return m; }
  return parseRules(spec, scope);
}
function definitionKind(f: SchemeValue, scope: Scope | null): string | undefined {
  if (f instanceof Pair && isId(f.car) && f.car.name.startsWith('define') && !macroFor(scope, f.car))
    return special(scope, f.car) ?? undefined;
}
function hasDefinitionHere(scope: Scope | null, id: SchId) {
  if (scope) return typeof scope.own(id) === 'object';
  return id instanceof Alias ? !!id.top : macros.has(id.name);
}
/* The variables that the definition F of this KIND binds. */
function definedVariables(f: Pair, kind: string): SchemeValue[] {
  switch (kind) {
    case 'define': {
      let id = (f.cdr as Pair).car;
      while (id instanceof Pair) id = id.car;
      return [id];
    }
    case 'define-values': return formalIds(parseParams((f.cdr as Pair).car));
    case 'define-record-type': {
      const [type, ctor, pred, ...fields] = arr(f.cdr);
      const typeId = type instanceof Pair ? type.car : type;
      return [...typeId instanceof Alias ? [typeId] : [], ctor instanceof Pair ? ctor.car : ctor, pred, ...fields.flatMap(field => arr((field as Pair).cdr))];
    }
  }
  return [];
}
function declareForm(f: Pair, scope: Scope | null, kind: string) {
  for (const id of definedVariables(f, kind)) declareVariable(scope, id);
  if (kind !== 'define-syntax') return;
  // Like internal variables, internal rules are visible in earlier procedure bodies.
  const args = f.cdr as Pair, id = args.car, spec = args.cdr instanceof Pair && args.cdr.car;
  if (isId(id) && !hasDefinitionHere(scope, id)
      && spec instanceof Pair && baseName(spec.car) === S['syntax-rules']) {
    const m = parseRules(spec, scope);
    if (scope) (scope.macros ??= new Map()).set(id, m);
    else if (id instanceof Alias) id.top = m;
    else macros.set(id.name, m);
    preparedRules.set(f, m);
  }
}
/* Before the definition F of a KIND compiles: what was a macro of this frame until here is a variable from now on. */
function redefine(f: Pair, scope: Scope, kind: string) {
  for (const id of definedVariables(f, kind)) if (hasDefinitionHere(scope, id as SchId)) scope.add(id);
}
// Reserve visible bindings, then expand only the heads needed to find the end of
// the definition prefix. Save those forms in source order: compiling an earlier
// initializer can now see later bindings, without running any transformer twice.
function compileBody<N>(forms: SchemeValue, scope: Scope | null, tail: boolean,
    compile: (x: SchemeValue, scope: Scope | null, tail: boolean) => N, sequence: (nodes: N[]) => N,
    step?: (node: N, loc: SrcLoc, scope: Scope | null) => N): N {
  function reserve(form: SchemeValue) {
    const kind = definitionKind(form, scope);
    if (kind && (scope || kind !== 'define-syntax')) declareForm(form as Pair, scope, kind);
  }
  // There is no earlier sibling to compile in a one-form body.
  if (forms instanceof Pair && forms.cdr === NIL) {
    reserve(forms.car);
    const node = compile(forms.car, scope, tail);
    const loc = step && !(forms.car instanceof Pair) && pairLocation(forms);
    return loc ? step!(node, loc, scope) : node;
  }
  function head(form: SchemeValue): SchemeValue {
    const exp = form instanceof Pair && compiledExpansion(form, scope);
    return exp ? head(exp.form) : form;
  }
  let prefix = true;
  // What this body defines as a variable first: a macro of that name comes after it, and is not compiled before.
  const variables = new Set<SchemeValue>();
  function prepare(seq: SchemeValue): (tail: boolean) => N {
    const list = arr(seq), nodes: N[] = [];
    for (const form of list) reserve(form);
    let begins: ((tail: boolean) => N)[] | undefined;
    for (let i = 0; prefix && i < list.length; i++) {
      const form = list[i] = head(list[i]);
      const kind = definitionKind(form, scope);
      if (kind === 'define-syntax' || kind === 'define-macro') {
        const decl = form as Pair, target = (decl.cdr as Pair).car;
        const id = kind === 'define-macro' && target instanceof Pair ? target.car : target;
        // A redefinition, unlike a fresh internal binding, is sequential.
        if (isId(id) && (variables.has(id) || hasDefinitionHere(scope, id) && !preparedRules.has(decl))) prefix = false;
        else nodes[i] = compile(form, scope, false);
      } else if (!kind && form instanceof Pair && special(scope, form.car) === 'begin') {
        // Splice for discovery, but keep the begin's tail position and stepping boundary.
        (begins ??= [])[i] = prepare(form.cdr);
      } else if (!kind) prefix = false;
      else if (scope) for (const id of definedVariables(form as Pair, kind)) {
        variables.add(id);
        if (hasDefinitionHere(scope, id as SchId)) prefix = false;
      }
    }
    return tail => {
      let c = seq;
      for (let i = 0; i < list.length; i++) {
        const last = tail && i === list.length - 1, form = list[i], begin = begins?.[i];
        let node = nodes[i] ?? (begin ? begin(last) : compile(form, scope, last));
        if (step) {
          const cell = c as Pair;
          const loc = begin ? pairLocation(form as Pair) : !(form instanceof Pair) ? pairLocation(cell.car instanceof Pair ? cell.car : cell) : undefined;
          if (loc) node = step(node, loc, scope);
          c = cell.cdr;
        }
        nodes[i] = node;
      }
      return sequence(nodes);
    };
  }
  return prepare(forms)(tail);
}
function parseParams(params: SchemeValue) {
  // Returns { names: [ids], rest: id|null, optional: [ids] } supporting #!optional and dotted rest.
  const names: SchemeValue[] = [], optional: SchemeValue[] = []; let rest: SchemeValue = null, mode = 0;
  let p = params;
  while (p instanceof Pair) {
    const x = p.car;
    if (x instanceof Sym && x.name === '#!optional') mode = 1;
    else if (x instanceof Sym && x.name === '#!rest') mode = 2;
    else if (mode === 2) rest = x;
    else if (mode === 1) optional.push(x);
    else names.push(x);
    p = p.cdr;
  }
  if (p !== NIL) rest = p;
  return { names, optional, rest };
}
function badCallArity(f: SchClosure, n: number, nReq: number, nOpt: number, hasRest: boolean): never {
  throw new SchemeError('wrong-number-of-arguments', `${f.procName || 'procedure'}: expected ${hasRest ? 'at least ' : ''}${nReq}${nOpt && !hasRest ? '..' + (nReq + nOpt) : ''} argument${nReq === 1 ? '' : 's'}, got ${n}`);
}
function makeLambda(params: SchemeValue, bodyForms: SchemeValue, scope: Scope | null, name: string | null, loc?: SrcLoc | null, generator = GEN): (env: SchFrame | null) => SchClosure {
  const { names, optional, rest } = parseParams(params);
  const all = [...names, ...optional]; if (rest) all.push(rest);
  const inner = new Scope(scope, all);
  let doc: string | null = null;
  if (bodyForms instanceof Pair && typeof bodyForms.car === 'string' && bodyForms.cdr !== NIL) { doc = bodyForms.car; bodyForms = bodyForms.cdr; }
  /* The source form, kept on every closure so a thread can be given a copy of it (pool.ts). */
  const srcForm = new Pair(S.lambda, new Pair(params, bodyForms));
  const nReq = names.length, nOpt = optional.length, hasRest = !!rest;
  const slotRest = nReq + nOpt + 1;
  const lambdaLoc = loc || null;
  const recipe: LiveRecipe = livePass?.recipe ?? {};
  const reusable: LiveBody = { forms: bodyForms, params: all, recipe };
  liveBodies.set(inner, reusable);
  // Keep a fast entry for synchronous consumers, even for a procedure defined by a live job.
  const pass: LivePass = { recipe, replay: livePass?.replay ?? false, cooperative: false, instrument: false };
  if (generator) {
    const run = withLivePass(pass, () => bodyG(bodyForms, inner, true));
    reusable.sawBreak = pass.sawBreak;
    return env => {
      const f = function (args: SchemeValue[]) { const t = sp; const frame = enterFrame(f, args); const r: SchemeValue = run.d ? run(frame) : driveSync(run(frame)); sp = t; return r; };
      f.procName = name || null; f.doc = doc; f.arity = nReq; f.rest = hasRest; f.optional = nOpt; f.params = params;
      f.src = srcForm; f.scope = inner; f.env = env; f.loc = lambdaLoc; f.gbody = run;
      if (name) debugNames.set(f, name);
      if (doc) aproposProcedures.add(f);
      return f;
    };
  }
  const run = withLivePass(pass, () => body(bodyForms, inner, true));
  reusable.sawBreak = pass.sawBreak;
  return env => {
    // At a given depth only one call is active. A small non-escaping scope can use its shadow
    // slot as workspace; a snapshot releases it at its real size before anyone sees the array.
    const f = SHADOW && !inner.frameMayEscape && !nOpt && !hasRest && inner.size === nReq + 1 && nReq <= 3 ? function (args: SchemeValue[]): SchemeValue {
      const n = args.length;
      if (n !== nReq) badCallArity(f, n, nReq, 0, false);
      // Read before borrowing: a host-supplied argument getter may itself call Scheme.
      const size = inner.size, a = n > 0 ? args[0] : null, b = n > 1 ? args[1] : null, c = n > 2 ? args[2] : null;
      const t = sp; if (t > depthLimit) depthExceeded();
      const e = shadowSlot(t);
      let frame: SchFrame;
      // The same closure captures the same parent env. A snapshot clears scratchSize before
      // publishing the frame, so a matching nonzero size leaves only the arguments to refresh.
      if (e.proc === f && e.scratchSize === size) {
        frame = e.frame!; frame[1] = a; frame[2] = b; frame[3] = c;
      } else {
        frame = e.scratchSize ? e.frame! : (e.frame = new Array(4));
        frame[0] = env; frame[1] = a; frame[2] = b; frame[3] = c;
        e.scratchSize = size; e.proc = f;
      }
      e.loc = site; sp = t + 1;
      const r = run(frame); sp = t; return r;
    } as SchClosure : function (args: SchemeValue[]): SchemeValue {
      const n = args.length;
      if (n < nReq || (!hasRest && n > nReq + nOpt)) badCallArity(f, n, nReq, nOpt, hasRest);
      const frame = new Array(inner.size);
      frame[0] = env;
      for (let i = 0; i < nReq + nOpt; i++) frame[i + 1] = i < n ? args[i] : false;
      if (hasRest) frame[slotRest] = n > nReq + nOpt ? listOf(args.slice(nReq + nOpt)) : NIL;
      if (SHADOW) {
        const t = sp; if (t > depthLimit) depthExceeded();
        const e = shadowSlot(t); e.proc = f; e.loc = site; e.frame = frame; e.scratchSize = 0; sp = t + 1;
        const r = run(frame); sp = t; return r;
      }
      return run(frame);
    } as SchClosure;
    f.procName = name || null; f.doc = doc; f.arity = nReq; f.rest = hasRest; f.optional = nOpt; f.params = params;
    f.src = srcForm; f.scope = inner; f.env = env; f.loc = lambdaLoc;
    if (name) debugNames.set(f, name);
    if (doc) aproposProcedures.add(f);
    return f;
  };
}
function compRef(id: SchemeValue, scope: Scope | null): SchNode {
  const r = lookup(scope, id);
  if (scan) scan.refs.push([id, r]);
  if (r && r.macro) throw new SchemeError('syntax-error', 'Macro used as a variable: ' + (baseName(id) as Sym).name);
  if (r) {
    const { depth, index } = r;
    if (depth === 0) return env => env![index];
    if (depth === 1) return env => (env![0] as SchFrame)[index];
    if (depth === 2) return env => ((env![0] as SchFrame)[0] as SchFrame)[index];
    return env => { let e = env as SchFrame; for (let d = 0; d < depth; d++) e = e[0] as SchFrame; return e[index]; };
  }
  const name = (baseName(id) as Sym).name;
  const box = variableBox(id);
  return () => { const v = box.value; if (v === undefined) return unboundRef(box, name); return v; };
}
/* The store of a value into ID (a define or a set!): (env, value) -> the form's value. */
function compStore(id: SchemeValue, scope: Scope | null, define: boolean, doc: string | null = null): (env: SchFrame | null, v: SchemeValue) => SchemeValue {
  const r = lookup(scope, checkId(id));
  if (scan) scan.refs.push([id, r]);
  if (r && r.macro) throw new SchemeError('syntax-error', 'Cannot assign to a macro: ' + (baseName(id) as Sym).name);
  if (r) {
    const { depth, index } = r, symbol = define ? baseName(id) as Sym : null;
    // Edwin publishes docstrings of ordinary named locals, but not of introduced bindings.
    const documentedName = doc && id instanceof Sym ? id : null;
    return (env, v) => {
      let e = env as SchFrame; for (let d = 0; d < depth; d++) e = e[0] as SchFrame;
      if (symbol && typeof v === 'function') {
        const proc = bindName(v as SchemeProcedure, symbol.name);
        if (doc) documentProcedure(proc, doc);
      } else if (documentedName) gdoc.set(documentedName.name, doc);
      e[index] = v;
      return symbol ?? UNSPEC;
    };
  }
  const symbol = baseName(id) as Sym, name = symbol.name, box = variableBox(id);
  if (define) {
    const publicDoc = doc && globals.get(name) === box;
    return (_, v) => {
      if (typeof v === 'function') bindName(v as SchemeProcedure, name);
      box.value = v;
      if (doc) {
        const stored = box.value; // A host accessor can transform the stored value.
        if (typeof stored === 'function') documentProcedure(stored as SchemeProcedure, doc);
        else if (publicDoc) gdoc.set(name, doc);
      }
      return symbol;
    };
  }
  return (env, v) => { if (box.value === undefined) return unboundSet(box, name, v); box.value = v; return UNSPEC; };
}
function compSet(id: SchemeValue, valc: SchNode, scope: Scope | null, define: boolean, doc: string | null = null): SchNode { const st = compStore(id, scope, define, doc); return env => st(env, valc(env)); }
type Formals = ReturnType<typeof parseParams>;
const formalIds = ({ names, rest }: Formals) => rest ? [...names, rest] : names;
/* What FORMALS name when V is delivered to them: one value for each of formalIds, or null when their number is wrong. */
function takeValues(v: SchemeValue, { names, rest }: Formals): SchemeValue[] | null {
  const vals = v instanceof Values ? v.vals : [v], n = names.length;
  if (rest ? vals.length < n : vals.length !== n) return null;
  return rest ? [...vals.slice(0, n), listOf(vals.slice(n))] : vals;
}
function valuesError(v: SchemeValue, { names, rest }: Formals, who: string) {
  const n = names.length;
  siteProc = null;
  return new SchemeError('wrong-number-of-arguments', `${who}: expected ${rest ? 'at least ' : ''}${n} value${n === 1 ? '' : 's'}, got ${v instanceof Values ? v.vals.length : 1}`);
}
function takenValues(v: SchemeValue, formals: Formals, who: string) {
  return takeValues(v, formals) ?? (signal(valuesError(v, formals, who), false), []);
}
function compValuesStore(formals: Formals, scope: Scope | null) {
  const setters = formalIds(formals).map(id => compStore(id, scope, true));
  return (env: SchFrame | null, vals: SchemeValue[]) => {
    for (let i = 0; i < setters.length; i++) setters[i](env, vals[i]);
    return UNSPEC;
  };
}
/* The arguments of a tail call, as a rest parameter and not as a literal. V8 counts for each array literal how much of what
   it made outlives a collection. From 85 % of a large enough number on it may make the next ones in the old generation,
   where a loop pays for each turn. All Scheme code shares the one literal of compCall, and what ran while Edwin started
   brought it to that limit in most processes. V8 keeps no such count for a rest parameter. */
const argsOf = (...args: SchemeValue[]): SchemeValue[] => args;
function compCall(form: Pair, scope: Scope | null, tail: boolean): SchNode {
  const fc = comp(form.car, scope, false);
  const argcs = arr(form.cdr).map(a => comp(a, scope, false));
  const n = argcs.length;
  const loc = pairLocation(form) || null;
  if (tail) {
    if (n === 0) return env => new TailCall(fc(env), [], loc);
    if (n === 1) return env => new TailCall(fc(env), [argcs[0](env)], loc);
    if (n === 2) return env => new TailCall(fc(env), argsOf(argcs[0](env), argcs[1](env)), loc);
    return env => { const f = fc(env), args = new Array(n); for (let i = 0; i < n; i++) args[i] = argcs[i](env); return new TailCall(f, args, loc); };
  }
  const call = makeCall(loc);
  if (n === 0) return env => call(fc(env), []);
  if (n === 1) return env => call(fc(env), [argcs[0](env)]);
  if (n === 2) return env => call(fc(env), [argcs[0](env), argcs[1](env)]);
  if (n === 3) return env => call(fc(env), [argcs[0](env), argcs[1](env), argcs[2](env)]);
  return env => { const f = fc(env), args = new Array(n); for (let i = 0; i < n; i++) args[i] = argcs[i](env); return call(f, args); };
}
function qq(x: SchemeValue, scope: Scope | null, depth: number): SchNode {
  if (x instanceof Pair) {
    const head = isId(x.car) && x.cdr instanceof Pair ? baseName(x.car) : null;
    if (head === S.unquote && depth === 1) return comp((x.cdr as Pair).car, scope, false);
    // The rest is a list of its own: ``(1 ,,@x) splices into the inner unquote.
    if (head === S.quasiquote || head === S.unquote || head === S['unquote-splicing'] && depth > 1) {
      const rest = qq(x.cdr, scope, head === S.quasiquote ? depth + 1 : depth - 1);
      return env => new Pair(head, rest(env));
    }
    // Build the list, splicing where needed.
    const parts: { splice?: SchNode; one?: SchNode }[] = []; let c: SchemeValue = x;
    while (c instanceof Pair) {
      if (isId(c.car) && c.cdr instanceof Pair && baseName(c.car) === S.unquote) break; // dotted unquote: `(a . ,b)
      const item = c.car;
      if (item instanceof Pair && isId(item.car) && baseName(item.car) === S['unquote-splicing'] && depth === 1) parts.push({ splice: comp((item.cdr as Pair).car, scope, false) });
      else parts.push({ one: qq(item, scope, depth) });
      c = c.cdr;
    }
    const tailc = c === NIL ? K(NIL) : qq(c, scope, depth);
    return env => {
      let r = tailc(env);
      for (let i = parts.length - 1; i >= 0; i--) {
        const p = parts[i];
        if (p.one) r = new Pair(p.one(env), r);
        else { const items = arr(p.splice!(env)); for (let j = items.length - 1; j >= 0; j--) r = new Pair(items[j], r); }
      }
      return r;
    };
  }
  if (Array.isArray(x)) { const lc = qq(listOf(x), scope, depth); return env => arr(lc(env)); }
  const v = strip(x); return K(v);
}
function comp(x: SchemeValue, scope: Scope | null, tail: boolean): SchNode {
  if (isId(x)) { if (isKeyword(baseName(x))) return K(baseName(x)); return compRef(x, scope); }
  if (!(x instanceof Pair)) return K(constantValue(x));
  const outer = compiling; if (x instanceof ReadPair) compiling = x;
  const exp = compiledExpansion(x, scope);
  const sf = exp ? null : special(scope, x.car);
  const c = exp ? comp(exp.form, scope, tail) : sf ? compSpecial(sf, x, scope, tail) : compCall(x, scope, tail);
  compiling = outer;
  return c;
}
function compSpecial(name: string, x: Pair, scope: Scope | null, tail: boolean): SchNode {
  if (scope && name.startsWith('define')) redefine(x, scope, name);
  const a = arr(x.cdr);
  const need = (n: number, msg?: string) => { if (a.length < n) throw new SchemeError('syntax-error', `${name}: ${msg || 'too few forms'} in ${write(strip(x))}`); };
  switch (name) {
    case 'quote': need(1); return K(compiledQuote(x, a[0]));
    case 'break': noteBreak(a); return K(UNSPEC);
    case 'quasiquote': need(1); return qq(a[0], scope, 1);
    case 'if': {
      need(2);
      const c = comp(a[0], scope, false), t = comp(a[1], scope, tail), e = a.length > 2 ? comp(a[2], scope, tail) : K(UNSPEC);
      return env => c(env) !== false ? t(env) : e(env);
    }
    case 'define': {
      need(1);
      const target = a[0];
      if (target instanceof Pair) {
        // (define (name . params) body...) and curried (define ((name a) b) ...)
        let nameSpec = target.car, params = target.cdr, bodyForms = (x.cdr as Pair).cdr;
        while (nameSpec instanceof Pair) { bodyForms = list(new Pair(S.lambda, new Pair(params, bodyForms))); params = nameSpec.cdr; nameSpec = nameSpec.car; }
        const lam = makeLambda(params, bodyForms, scope, baseName(nameSpec as SchId).name, pairLocation(x));
        return compSet(nameSpec, lam, scope, true);
      }
      if (!isId(target)) throw new SchemeError('syntax-error', 'define: bad target ' + write(strip(target)));
      if (a.length === 1) return compSet(target, K(UNSPEC), scope, true);
      let valForm = a[1], doc: string | null = null;
      if (typeof valForm === 'string' && a.length > 2) { doc = valForm; valForm = a[2]; }
      return compSet(target, comp(valForm, scope, false), scope, true, doc);
    }
    case 'set!': need(2); return compSet(a[0], comp(a[1], scope, false), scope, false);
    case 'lambda': need(1); return makeLambda(a[0], (x.cdr as Pair).cdr, scope, null, pairLocation(x));
    case 'named-lambda': { need(1); const spec = a[0] as Pair; return makeLambda(spec.cdr, (x.cdr as Pair).cdr, scope, baseName(spec.car as SchId).name, pairLocation(x)); }
    case 'begin': return body(x.cdr, scope, tail);
    case 'let': {
      need(1);
      if (isId(a[0])) {
        // named let
        const nm = a[0], bindings = arr(a[1]).map(b => b instanceof Pair ? [b.car, b.cdr === NIL ? UNSPEC : (b.cdr as Pair).car] : [b, UNSPEC]);
        const loopScope = new Scope(scope, [nm]);
        const lam = makeLambda(listOf(bindings.map(b => b[0])), ((x.cdr as Pair).cdr as Pair).cdr, loopScope, baseName(nm).name, pairLocation(x));
        const inits = bindings.map(b => comp(b[1] === UNSPEC ? false : b[1], scope, false));
        return env => { const frame: SchFrame = [env, null]; const f = lam(frame); frame[1] = f; const args = inits.map(i => i(env)); return tail ? new TailCall(f, args) : callProc(f, args); };
      }
      const bindings = arr(a[0]).map(b => b instanceof Pair ? [b.car, b.cdr === NIL ? false : (b.cdr as Pair).car] : [b, false]);
      const inits = bindings.map(b => comp(b[1], scope, false));
      const inner = new Scope(scope, bindings.map(b => b[0]));
      const run = body((x.cdr as Pair).cdr, inner, tail);
      const n = inits.length;
      return env => { const frame = new Array(inner.size); frame[0] = env; for (let i = 0; i < n; i++) frame[i + 1] = inits[i](env); return run(frame); };
    }
    case 'let*': {
      need(1);
      const { first, inner, steps } = letStar(a[0], scope, (init, at) => comp(init, at, false));
      const run = body((x.cdr as Pair).cdr, inner, tail);
      return env => { const frame = new Array(first.size); frame[0] = env; for (const [slot, ic] of steps) frame[slot] = ic(frame); return run(frame); };
    }
    case 'letrec': case 'letrec*': {
      need(1);
      const bindings = arr(a[0]).map(b => [(b as Pair).car, (b as Pair).cdr === NIL ? false : ((b as Pair).cdr as Pair).car]);
      const inner = new Scope(scope, bindings.map(b => b[0]));
      const inits = bindings.map(([id, init]) => { const c = comp(init, inner, false); const nm = baseName(id as SchId).name; return (env: SchFrame | null) => { const v = c(env); return typeof v === 'function' ? bindName(v as SchemeProcedure, nm) : v; }; });
      const run = body((x.cdr as Pair).cdr, inner, tail);
      return env => { const frame = new Array(inner.size); frame[0] = env; for (let i = 0; i < inits.length; i++) frame[i + 1] = inits[i](frame); return run(frame); };
    }
    case 'cond': {
      const clauses = a.map(cl => {
        const c = arr(cl);
        if (auxiliary(c[0], scope, S.else)) return { els: body((cl as Pair).cdr, scope, tail) };
        if (c.length > 1 && auxiliary(c[1], scope, S['=>'])) return { test: comp(c[0], scope, false), arrow: comp(c[2], scope, false) };
        return { test: comp(c[0], scope, false), run: c.length > 1 ? body((cl as Pair).cdr, scope, tail) : null };
      });
      return env => {
        for (const cl of clauses) {
          if (cl.els) return cl.els(env);
          const v = cl.test(env);
          if (v !== false) { if (cl.arrow) { const f = cl.arrow(env); return tail ? new TailCall(f, [v]) : callProc(f, [v]); } return cl.run ? cl.run(env) : v; }
        }
        return UNSPEC;
      };
    }
    case 'case': {
      need(1);
      const keyc = comp(a[0], scope, false);
      const clauses = a.slice(1).map(cl => {
        const c = arr(cl);
        const els = auxiliary(c[0], scope, S.else);
        const data = els ? null : arr(strip(c[0]));
        if (c.length > 1 && auxiliary(c[1], scope, S['=>'])) return { els, data, arrow: comp(c[2], scope, false) };
        return { els, data, run: body((cl as Pair).cdr, scope, tail) };
      });
      return env => {
        const k = keyc(env);
        for (const cl of clauses) {
          if (cl.els || cl.data!.some(d => eqv(d, k))) { if (cl.arrow) { const f = cl.arrow(env); return tail ? new TailCall(f, [k]) : callProc(f, [k]); } return cl.run(env); }
        }
        return UNSPEC;
      };
    }
    case 'and': {
      if (!a.length) return K(true);
      const cs = a.map((e, i) => comp(e, scope, tail && i === a.length - 1));
      return env => { let v: SchemeValue = true; for (let i = 0; i < cs.length; i++) { v = cs[i](env); if (v === false) return false; } return v; };
    }
    case 'or': {
      if (!a.length) return K(false);
      const cs = a.map((e, i) => comp(e, scope, tail && i === a.length - 1));
      return env => { for (let i = 0; i < cs.length; i++) { const v = cs[i](env); if (v !== false) return v; } return false; };
    }
    case 'when': { need(1); const c = comp(a[0], scope, false), run = body((x.cdr as Pair).cdr, scope, tail); return env => c(env) !== false ? run(env) : UNSPEC; }
    case 'unless': { need(1); const c = comp(a[0], scope, false), run = body((x.cdr as Pair).cdr, scope, tail); return env => c(env) === false ? run(env) : UNSPEC; }
    case 'do': {
      need(2);
      const specs = arr(a[0]).map(s => { const ss = arr(s); return { id: ss[0], init: ss[1], step: ss.length > 2 ? ss[2] : null }; });
      const inner = new Scope(scope, specs.map(s => s.id));
      const inits = specs.map(s => comp(s.init, scope, false));
      const steps = specs.map(s => s.step === null ? null : comp(s.step, inner, false));
      const endSpec = arr(a[1]);
      const test = comp(endSpec[0], inner, false), result = body((a[1] as Pair).cdr, inner, tail);
      const cmds = body(((x.cdr as Pair).cdr as Pair).cdr, inner, false);
      return env => {
        let frame = new Array(inner.size); frame[0] = env;
        for (let i = 0; i < inits.length; i++) frame[i + 1] = inits[i](env);
        for (;;) {
          if (test(frame) !== false) return result(frame);
          tick();
          cmds(frame);
          const next = new Array(inner.size); next[0] = env;
          for (let i = 0; i < steps.length; i++) next[i + 1] = steps[i] ? steps[i]!(frame) : frame[i + 1];
          frame = next;
        }
      };
    }
    case 'define-syntax': case 'let-syntax': case 'letrec-syntax': {
      if (name === 'define-syntax') {
        need(2);
        const id = a[0], spec = a[1];
        let m: SchMacro;
        if (spec instanceof Pair && isId(spec.car) && baseName(spec.car) === S['syntax-rules']) m = definedRules(x, spec, scope);
        else m = transformer(scope, (own, frame) => comp(spec, own, false)(frame));
        installMacro(x, scope, id, m);
        return K(baseName(id));
      }
      const inner = new Scope(scope, []); inner.macros = new Map();
      for (const b of arr(a[0])) { const bb = arr(b); inner.macros.set(bb[0], parseRules(bb[1], name === 'letrec-syntax' ? inner : scope)); }
      const run = body((x.cdr as Pair).cdr, inner, tail);
      return env => run([env]);
    }
    case 'define-macro': {
      need(2);
      const target = a[0];
      const nameId = target instanceof Pair ? target.car : target;
      const m = transformer(scope, (own, frame) => (target instanceof Pair
        ? makeLambda(target.cdr, (x.cdr as Pair).cdr, own, baseName(nameId as SchId).name, pairLocation(x)) : comp(a[1], own, false))(frame));
      installMacro(x, scope, nameId, m);
      return K(baseName(nameId));
    }
    case 'parameterize': {
      need(1);
      const bs = arr(a[0]).map(b => { const bb = arr(b); return [comp(bb[0], scope, false), comp(bb[1], scope, false)]; });
      const run = body((x.cdr as Pair).cdr, scope, false);
      return env => {
        const ps = bs.map(([pc, vc]): [Param, SchemeValue] => { const p = pc(env); if (!(p instanceof Param)) throw typeErr('parameter', p, 'parameterize'); const v = vc(env); return [p, p.converter ? callProc(p.converter, [v]) : v]; });
        const old = ps.map(([p]) => p.value);
        for (const [p, v] of ps) p.value = v;
        try { return run(env); } finally { ps.forEach(([p], i) => { p.value = old[i]; }); }
      };
    }
    case 'guard': {
      /* (guard (var clause...) body...). The guard is a handler: the clause tests run where the
         condition was raised, before unwinding, so a guard with no matching clause lets the outer
         handlers see the condition in place; the chosen clause's body runs after unwinding to the
         guard. Quit and scheme-interrupt conditions pass through. */
      need(2);
      const spec = a[0] as Pair, v = spec.car;
      const inner = new Scope(scope, [v]);
      const cls = arr(spec.cdr).map(cl => {
        const c = arr(cl);
        if (auxiliary(c[0], inner, S.else)) return { test: null, run: body((cl as Pair).cdr, inner, false) };
        if (c.length > 2 && auxiliary(c[1], inner, S['=>'])) return { test: comp(c[0], inner, false), arrow: comp(c[2], inner, false) };
        return { test: comp(c[0], inner, false), run: c.length > 1 ? body((cl as Pair).cdr, inner, false) : null };
      });
      const run = body((x.cdr as Pair).cdr, scope, false);
      return env => {
        const tag = {};
        const choose = (obj: SchemeValue): [number, SchemeValue] | null => {
          if (isPassive(obj)) return null;
          const frame = [env, obj];
          for (let i = 0; i < cls.length; i++) { const t = cls[i].test; if (!t) return [i, true]; const tv = t(frame); if (tv !== false) return [i, tv]; }
          return null;
        };
        const saved = handlers, s = sp;
        handlers = { h: obj => { const c = choose(obj); if (!c) return DECLINE; throw new Unwind(tag, obj, c); }, js: true, next: saved };
        let obj: SchemeValue, c: SchemeValue[] | null;
        try { return run(env); }
        catch (thrown) {
          const e = hostCondition(thrown);
          if (e instanceof Unwind && e.tag === tag) { obj = e.a; c = e.b; }
          else if (e instanceof Interrupt || e instanceof Escape || e instanceof Unwind || ((e instanceof SchemeError || e instanceof Raise) && e.signalled)) throw e;
          else if (e instanceof RangeError) {
            /* The JavaScript stack ran out before the shadow stack's cap (R4.34): the stack is unwound
               already, so the clauses see a recursion-depth condition here, after unwinding. */
            handlers = saved;
            obj = new SchemeError('recursion-depth', `Recursion too deep: the JavaScript stack ran out at depth ${Math.max(0, sp - 1)}`, []);
            sp = s;
            c = choose(obj);
            if (!c) throw e;
          } else if (e instanceof SchemeError) {
            try { signal(e, false); } catch (e2) { if (e2 instanceof Unwind && e2.tag === tag) { obj = e2.a; c = e2.b; } else throw e2; }
          } else {
            /* Another JS exception: unwound already; the clauses see it as it is. */
            handlers = saved; sp = s;
            obj = e instanceof Raise ? e.obj : e;
            c = choose(obj);
            if (!c) throw e;
          }
        } finally { handlers = saved; }
        sp = s;
        const frame = [env, obj], cl = cls[c![0] as number];
        if (cl.arrow) return callProc(cl.arrow(frame), [c![1]]);
        return cl.run ? cl.run(frame) : c![1];
      };
    }
    case 'define-record-type': {
      need(3);
      const typeName = a[0] instanceof Pair ? a[0].car : a[0];
      /* (define-record-type (name :printer proc) ...): PROC is called as (proc record port). */
      let printerc = null;
      if (a[0] instanceof Pair) { const o = arr(a[0].cdr); for (let i = 0; i + 1 < o.length; i += 2) if (isId(o[i]) && baseName(o[i] as SchId).name === ':printer') printerc = comp(o[i + 1], scope, false); }
      const ctorSpec = a[1], predName = a[2], fields = a.slice(3).map(f => arr(f));
      const fieldNames = fields.map(f => baseName(f[0] as SchId));
      const rt = compiledRecord(x, baseName(typeName as SchId).name, fieldNames.map(s => s.name));
      const tag = <F extends SchemeProcedure>(f: F) => { f.recordType = rt; return f; };
      const defs: [SchemeValue, SchNode][] = [];
      defs.push([typeName, K(rt)]);
      if (ctorSpec instanceof Pair) {
        const ctorName = ctorSpec.car, ctorFields = arr(ctorSpec.cdr).map(baseName);
        const idx = ctorFields.map(f => fieldNames.indexOf(f as Sym));
        defs.push([ctorName, K(tag(named(arity(args => { const r = schemeRecord(rt, new Array(fieldNames.length).fill(false)); idx.forEach((k, i) => { r.fields[k] = args[i]; }); return r; }, idx.length), baseName(ctorName as SchId).name)))]);
      } else if (isId(ctorSpec)) defs.push([ctorSpec, K(tag(named(args => schemeRecord(rt, [...args]), baseName(ctorSpec).name)))]);
      if (predName !== false) defs.push([predName, K(tag(named(arity(args => args[0] instanceof Record && args[0].type === rt, 1), baseName(predName as SchId).name)))]);
      fields.forEach((f, k) => {
        if (f[1]) defs.push([f[1], K(tag(named(arity(args => { if (!(args[0] instanceof Record) || args[0].type !== rt) throw typeErr(rt.name, args[0], baseName(f[1] as SchId).name); return args[0].fields[k]; }, 1), baseName(f[1] as SchId).name)))]);
        if (f[2]) defs.push([f[2], K(tag(named(arity(args => { if (!(args[0] instanceof Record) || args[0].type !== rt) throw typeErr(rt.name, args[0], baseName(f[2] as SchId).name); args[0].fields[k] = args[1]; return UNSPEC; }, 2), baseName(f[2] as SchId).name)))]);
      });
      const setters = defs.map(([id, vc]) => compSet(id, vc, scope, true));
      return env => { if (printerc) rt.printer = printerc(env); for (const s of setters) s(env); return baseName(typeName); };
    }
    case 'let-values': case 'receive': case 'define-values': {
      if (name === 'receive') {
        need(2);
        const formals = parseParams(a[0]), prodc = comp(a[1], scope, false);
        const inner = new Scope(scope, formalIds(formals));
        const run = body(((x.cdr as Pair).cdr as Pair).cdr, inner, tail);
        return env => { const vals = takenValues(prodc(env), formals, name); const frame = new Array(inner.size); frame[0] = env; for (let i = 0; i < vals.length; i++) frame[i + 1] = vals[i]; return run(frame); };
      }
      if (name === 'define-values') {
        need(2);
        const formals = parseParams(a[0]), prodc = comp(a[1], scope, false);
        const store = compValuesStore(formals, scope);
        return env => store(env, takenValues(prodc(env), formals, name));
      }
      need(1);
      const bs = arr(a[0]).map(b => { const bb = arr(b); return { formals: parseParams(bb[0]), prod: comp(bb[1], scope, false) }; });
      const inner = new Scope(scope, bs.flatMap(b => formalIds(b.formals)));
      const run = body((x.cdr as Pair).cdr, inner, tail);
      return env => {
        const frame = new Array(inner.size); frame[0] = env; let k = 1;
        for (const b of bs) for (const v of takenValues(b.prod(env), b.formals, name)) frame[k++] = v;
        return run(frame);
      };
    }
    case 'assert': { need(1); const c = comp(a[0], scope, false); const src = write(strip(a[0])); return env => { if (c(env) === false) { siteProc = null; signal(new SchemeError('assertion-failed', 'Assertion failed: ' + src), false); } return true; }; }
    case 'delay': {
      if (scope) scope.frameMayEscape = true;
      need(1); const c = comp(a[0], scope, false);
      return env => {
        let done = false, v: SchemeValue;
        // The expression itself may force this promise. Keep the first completed value.
        const p = () => { if (!done) { const result = c(env); if (!done) { v = result; done = true; } } return v; };
        p.isPromise = true;
        return p;
      };
    }
    case 'case-lambda': {
      const clauses = a.map(cl => makeLambda((cl as Pair).car, (cl as Pair).cdr, scope, null, pairLocation(cl as Pair) || pairLocation(x)));
      return env => {
        const fs = clauses.map(c => c(env));
        const pick = (args: SchemeValue[]) => {
          for (const f of fs) if (args.length >= f.arity && (f.rest || args.length <= f.arity + f.optional)) return f;
          throw new SchemeError('wrong-number-of-arguments', 'case-lambda: no clause for ' + args.length + ' arguments');
        };
        const f = (args: SchemeValue[]) => pick(args)(args);
        f.gen = function* (args: SchemeValue[]) { return yield* applyG(pick(args), args); };
        f.slicesCalls = true;
        return f;
      };
    }
    case 'the-environment': if (scope) scope.frameMayEscape = true; return scope ? env => new Environment(scope, env) : K(GLOBAL_ENV);
    case 'include': case 'include-ci': return body(compiledInclude(x, a, name === 'include-ci'), scope, tail);
  }
  throw new SchemeError('syntax-error', 'Unknown special form ' + name);
}
/* ---------- generator mode (R4.38) ---------- */
/* In generator mode the compiler emits generator closures. A compiled node is a generator
   function of the frame, run with yield*, unless it can call no compound procedure: constants,
   variable references, lambda, and calls to core primitives with such nodes as arguments stay
   plain closures flagged .d (consumers test the flag and call them). A
   compound procedure compiled in this mode carries gbody, the generator node of its body, and its
   plain JS entry drives that body to completion (driveSync) for callers that cannot yield: JS
   primitives without a generator variant, and direct-mode code. There a blocking primitive signals
   cannot-block. A node yields a Block (wait for a promise), PREEMPT (the time slice is over) or a
   Suspend (the debugger holds the thread); edwind's scheduler resumes the thread with the promise's
   value, or throws into it. Thread state (the shadow stack, handlers, restarts, dynamic bindings)
   is swapped by switchTo. A global unbound when compiled compiles to a generator node, so the
   unbound-variable restarts (use-value, store-value) can hold the thread in the debugger. */
interface Block { promise: Promise<unknown>; what: string | null }
class Block { constructor(promise: Promise<unknown>, what?: string | null) { this.promise = promise; this.what = what || null; } }
interface Suspend extends SchemeSuspend {}
class Suspend { constructor(condition: SchemeValue, continuable: boolean) { this.condition = condition; this.continuable = continuable; } }
const PREEMPT = { toString() { return '#<preempt>'; } };
const D1 = (f: SchNode): SchDNode => { (f as SchDNode).d = true; return f as SchDNode; };
const canSuspendHere = () => TS.canSuspend && TS.syncDepth === 0;
/* An editor cancellation is a host unwind, not a Scheme condition. */
class Interrupt extends Error {
  #interrupt() {}
  static has(x: unknown) { return isObjKey(x) && #interrupt in x; }
  constructor() { super('Evaluation interrupted'); this.name = 'SchemeInterrupt'; }
}
function checkInterrupt() {
  if (TS.interrupted) {
    TS.interrupted = false;
    if (!TS.unwinding) { TS.unwinding = true; throw new Interrupt(); }
  }
}

/* A locals preview examines at most 64 scope/frame pairs and 256 named slots,
   including empty scopes and shadowed or uninitialized bindings. Report whether
   the walk stopped early, even when it didn't find another displayable binding. */
function* debugLocals(scope: SchemeScope | null, frame: SchemeValue[] | null, bounded = true,
    includeAliases = true): Generator<[string, SchemeValue], boolean> {
  const seen = new Set<string>();
  let scopes = 64, slots = 256;
  // OF is the whole scope of VALUES, S the part of it whose names come next: with those that an environment defined there.
  for (let of = scope, s = scope, values = frame; s && values; s = s.before ?? (values = values[0] as SchFrame | null, of = of!.parent)) {
    if (bounded && !scopes--) return true;
    s = frameViews.get(values)?.get(s as Scope) ?? s;
    for (const id of s.macros?.keys() ?? []) {
      if (bounded && !slots--) return true;
      if (id instanceof Sym) seen.add(id.name);
    }
    const names = s.names, count = names.size;
    if (!count) continue;
    const entries = names[Symbol.iterator]();
    for (let i = 0; i < count; i++) {
      if (bounded && !slots--) return true;
      const [id, slot] = entries.next().value!;
      const sym = includeAliases ? baseName(id) : id;
      if (!(sym instanceof Sym) || seen.has(sym.name) || !Object.hasOwn(values, slot)) continue;
      seen.add(sym.name);
      yield [sym.name, values[slot]];
    }
  }
  return false;
}

/* Flat live call stack: one slot group per active Scheme frame, reused by tail calls.
   A call records the lexical environment of its caller only while that caller is suspended. */
const LIVE_STRIDE = 5, LIVE_PROC = 0, LIVE_LOC = 1, LIVE_SCOPE = 2, LIVE_FRAME = 3, LIVE_SERIAL = 4;
class StepPause implements SchemeStepPause {
  private readonly owner: Stepper;
  readonly reason: SchemeStopReason;
  readonly proc: SchemeValue;
  readonly depth: number;
  readonly environment: Environment;
  readonly loc: SchemePlainLoc | null;
  readonly locals = new Map<string, SchemeValue>();
  readonly localsTruncated: boolean;
  readonly frames: SchemeFrame[] = [];
  readonly serial = TS.liveStack.at(-1) as number | undefined;
  readonly level = TS.level;
  constructor(owner: Stepper, reason: SchemeStopReason, loc: SrcLoc | null, scope: Scope | null, frame: SchFrame | null) {
    this.owner = owner; this.reason = reason;
    const stack = TS.liveStack, top = stack.length - LIVE_STRIDE;
    this.proc = (stack[top + LIVE_PROC] as SchemeValue) ?? null;
    this.depth = stack.length / LIVE_STRIDE;
    this.loc = loc?.plain() ?? null;
    this.environment = scope ? new Environment(scope, frame) : GLOBAL_ENV;
    const locals = debugLocals(scope, frame);
    let local = locals.next();
    for (; !local.done; local = locals.next()) this.locals.set(...local.value);
    this.localsTruncated = local.value;
    for (let at = top; at >= 0; at -= LIVE_STRIDE) {
      this.frames.push({
        proc: stack[at + LIVE_PROC] as SchemeValue,
        frame: stack[at + LIVE_FRAME] as SchFrame | null,
        scope: stack[at + LIVE_SCOPE] as Scope | null,
        loc: (stack[at + LIVE_LOC] as SrcLoc | null)?.plain() ?? null,
      });
    }
  }
  step(mode: SchemeStepMode) {
    if (this.owner.stop !== this) return;
    this.owner.mode = mode;
    if (mode === 'continue') this.owner.stop = null;
  }
}
class Stepper implements SchemeStepper {
  stop: StepPause | null = null;
  mode: SchemeStepMode;
  constructor(mode: SchemeStepMode) { this.mode = mode; }
  pause(reason: SchemeStopReason, loc: SrcLoc | null, scope: Scope | null, frame: SchFrame | null) {
    return (this.stop = new StepPause(this, reason, loc, scope, frame));
  }
  wants(loc: SrcLoc | null) {
    if (this.mode === 'continue') return false;
    const last = this.stop;
    if (!last) return this.mode === 'into' || this.mode === 'over';
    const depth = TS.liveStack.length / LIVE_STRIDE;
    if (this.mode === 'out') return depth < last.depth;
    const sameCall = TS.liveStack.at(-1) === last.serial;
    if (this.mode === 'over' && (depth > last.depth || (depth === last.depth && (!sameCall || TS.level > last.level)))) return false;
    return !sameCall || !loc || !last.loc || last.loc.binding !== loc.info.binding || last.loc.file !== loc.file || last.loc.line !== loc.line || last.loc.col !== loc.col;
  }
}
function createStepper(mode: SchemeStepMode = 'into') { return new Stepper(mode); }
const activeStepper = () => canSuspendHere() && !TS.unwinding && TS.stepper instanceof Stepper ? TS.stepper : null;
function breakpointStepper() {
  if (!canSuspendHere() || TS.unwinding || !TS.liveEvaluation) return null;
  return activeStepper() ?? (TS.stepper = createStepper('continue'));
}
function* pauseLive(stepper: Stepper, reason: SchemeStopReason, loc: SrcLoc | null, scope: Scope | null, frame: SchFrame | null) {
  try { yield stepper.pause(reason, loc, scope, frame); }
  finally { stepT0 = performance.now(); }
  checkInterrupt();
}
/* What SCOPE binds up to this source site. The names and macros that follow are new ones of SCOPE, which finds these before
   them: a stop does not see what comes later, and what is defined at the stop is seen later. */
function stepScope(scope: Scope | null): Scope | null {
  if (!scope) return null;
  const parent = stepScope(scope.parent), before = scope.before;
  if (before && before.parent === parent && !scope.names.size && !scope.macros) return before;
  const at = new Scope(parent, []);
  at.names = scope.names; at.macros = scope.macros; at.before = before; at.whole = scope.whole; at.frame = scope.frame;
  scope.names = new Map(); scope.macros = null; scope.before = at;
  return at;
}
function stepNode(run: SchGNode, loc: SrcLoc, scope: Scope | null): SchYNode {
  const lexical = stepScope(scope);
  return function* (frame) {
    const stepper = activeStepper();
    if (!stepper) return run.d ? run(frame) : yield* run(frame);
    const level = TS.level;
    try {
      if (stepper.wants(loc)) yield* pauseLive(stepper, 'step', loc, lexical, frame);
      TS.level = level + 1;
      return run.d ? run(frame) : yield* run(frame);
    } finally { TS.level = level; }
  };
}
const breakpointNames = new Set<string>(), tracedNames = new Set<string>();
function noteBreak(args: SchemeValue[]) {
  if (args.length) throw new SchemeError('syntax-error', 'break: expected no arguments');
  if (livePass) livePass.sawBreak = true;
}
function toggleName(names: Set<string>, name: string, enabled: boolean) {
  if (enabled) names.add(name); else names.delete(name);
  return enabled;
}
function setBreakpoint(name: string, enabled = true) { return toggleName(breakpointNames, name, enabled); }
function setTrace(name: string, enabled = true) { return toggleName(tracedNames, name, enabled); }
function configureNames(who: string, args: SchemeValue[], names: Set<string>, enabled: boolean) {
  const keys = args.map(value => {
    if (isId(value)) return baseName(value).name;
    if (typeof value === 'string') return value;
    if (typeof value === 'function' && (value as SchemeProcedure).procName) return (value as SchemeProcedure).procName!;
    throw typeErr('procedure with a name, symbol or string', value, who);
  });
  if (!enabled && !keys.length) names.clear();
  for (const name of keys) toggleName(names, name, enabled);
  return listOf([...names].sort().map(intern));
}
function traceLine(depth: number, phase: string, name: string, value: SchemeValue) {
  const port = curOut.value;
  if (port instanceof Port && port.output && port.open) port.put(`${'  '.repeat(depth - 1)}${depth} ${phase} ${name} ${writePreview(value)}\n`);
}
function liveBody(f: SchClosure, body: LiveBody, instrument: boolean): LiveCode {
  const compiled = instrument ? body.stepped : body.plain;
  if (compiled) return compiled;
  const scope = new Scope(f.scope.parent, body.params);
  const run = withLivePass({ recipe: body.recipe, replay: true, cooperative: true, instrument }, () => bodyG(body.forms, scope, true));
  const code = { run, scope };
  if (instrument) body.stepped = code; else body.plain = code;
  return code;
}
// Pure Scheme control and higher-order primitives propagate slices. Host primitives
// keep their ordinary entry in a non-waiting command (it can itself return a promise,
// e.g. job-wait installs its foreground quit handler there rather than in .gen).
function primitiveGenerator(p: SchemeProcedure) {
  const gen = p.gen;
  return gen && TS.slicesOnly && !p.slicesCalls ? undefined : gen;
}
/* Live dispatch is cooperative independently of debugging. Plain live bodies contain no step
   nodes; select a stepped body only for an explicit step or a procedure with a breakpoint. */
function* applyLiveG(f: SchemeValue, args: SchemeValue[], loc: SrcLoc | null,
                     callerScope?: Scope | null, callerFrame?: SchFrame | null): SchemeGen {
  const s = sp, stack = TS.liveStack, top = stack.length, caller = top - LIVE_STRIDE, level = TS.level;
  const capture = caller >= 0 && callerScope !== undefined;
  const oldScope = capture ? stack[caller + LIVE_SCOPE] : null, oldFrame = capture ? stack[caller + LIVE_FRAME] : null;
  if (capture) { stack[caller + LIVE_SCOPE] = callerScope; stack[caller + LIVE_FRAME] = callerFrame; }
  const depth = top / LIVE_STRIDE + 1;
  try {
    for (;;) {
      if (liveTick()) { yield PREEMPT; checkInterrupt(); }
      stack.length = top; TS.level = 0;
      let r: SchemeValue, tracedName: string | null = null;
      if (f instanceof Sym) { const target = globals.get(f.name)?.value; if (typeof target === 'function') f = target; }
      if (typeof f === 'function') {
        const p = f as SchemeProcedure, name = p.procName;
        if (SHADOW) { site = loc; siteProc = f; }
        const body = p.scope ? liveBodies.get(p.scope as Scope) : undefined;
        const namedBreak = name && breakpointNames.has(name) ? breakpointStepper() : null;
        const stepper = namedBreak ?? activeStepper();
        tracedName = !TS.unwinding && name && tracedNames.has(name) ? name : null;
        if (tracedName) traceLine(depth, '→', tracedName, args);
        const code = body && liveBody(f as SchClosure, body, !TS.unwinding && !!(namedBreak || body.sawBreak || stepper && stepper.mode !== 'continue'));
        const run = code ? code.run : p.gbody as SchGNode | undefined;
        if (run) {
          if (SHADOW && sp > depthLimit) yield* depthExceededG();
          const frame = enterFrame(f as SchClosure, args), source = p.loc as SrcLoc | null | undefined;
          const scope = code ? code.scope : p.scope as Scope;
          stack.push(f, loc, scope, frame, ++TS.callSerial);
          if (stepper && (namedBreak || source && stepper.wants(source)))
            yield* pauseLive(stepper, namedBreak ? 'breakpoint' : 'step', source ?? loc, scope, frame);
          r = run.d ? run(frame) : yield* run(frame);
          sp = s;
        } else {
          if (namedBreak) {
            stack.push(f, loc, null, null, ++TS.callSerial);
            yield* pauseLive(namedBreak, 'breakpoint', loc, null, null);
            stack.length = top;
          }
          const gen = primitiveGenerator(p);
          r = gen ? yield* gen(args) : p(args) as SchemeValue;
        }
      } else if (f instanceof Param && args.length && f.converter) {
        f.value = yield* applyLiveG(f.converter, [args[0]], loc); r = UNSPEC;
      } else r = callProc(f, args);
      if (!(r instanceof TailCall || r instanceof LiveTailCall)) {
        if (tracedName) traceLine(depth, '←', tracedName, r);
        return r;
      }
      if (r instanceof LiveTailCall) {
        const stepper = activeStepper();
        if (stepper && stepper.wants(r.loc)) yield* pauseLive(stepper, 'step', r.loc, r.scope, r.frame);
      }
      if (tracedName) traceLine(depth, '↪', tracedName, r.f);
      f = r.f; args = r.args; if (r.loc) loc = r.loc;
    }
  } catch (e) { yield* unwoundG(e, s); }
  finally {
    stack.length = top; TS.level = level; sp = s;
    if (capture) { stack[caller + LIVE_SCOPE] = oldScope; stack[caller + LIVE_FRAME] = oldFrame; }
  }
}

const isPrimitive = (v: SchemeValue) => typeof v === 'function' && (v as SchemeProcedure).scope === undefined && (v as SchemeProcedure).gbody === undefined && (v as SchemeProcedure).gen === undefined;
const cannotBlock = (what: string | null) => new SchemeError('cannot-block', `Cannot wait here${what ? ' for ' + what : ''}: this code runs where its thread cannot be suspended`, []);
/* Run the generator IT to completion here: slices are ignored, a wait is refused. */
function driveSync<T>(it: Generator<unknown, T, unknown>): T {
  const thread = TS;
  thread.syncDepth++;
  try {
    let r = it.next();
    while (!r.done) {
      const y = r.value;
      if (y === PREEMPT) r = it.next();
      else r = it.throw(cannotBlock(y instanceof Block ? y.what : y instanceof Suspend ? 'the debugger' : null));
    }
    return r.value;
  } finally { thread.syncDepth--; }
}
const syncNode = (c: SchGNode, env: SchFrame | null) => c.d ? c(env) : driveSync(c(env));
/* Bind the parameter P to V for the current thread until the returned function is called. */
function bindDyn(p: Param, v: SchemeValue) {
  const dyn = TS.dyn, base = dyn.length;
  dyn.push(p, p.value, v); p.value = v;
  return () => { for (let i = dyn.length - 3; i >= base; i -= 3) (dyn[i] as Param).value = dyn[i + 1]; dyn.length = base; };
}
function* withDynG(p: Param, v: SchemeValue, run: () => SchemeGen): SchemeGen { const undo = bindDyn(p, v); try { return yield* run(); } finally { undo(); } }
/* Copy active values, not handlers or restarts. Rebind in order so nested bindings of the
   same parameter are restored correctly, including when the debugger itself yields. */
function* withThreadDynamics<T>(source: ThreadState, run: () => SchemeGen<T>): SchemeGen<T> {
  if (source === TS) return yield* run();
  const from = source.dyn, into = TS.dyn, base = into.length;
  for (let i = 0; i < from.length; i += 3) {
    const p = from[i] as Param, v = from[i + 2];
    into.push(p, p.value, v); p.value = v;
  }
  try { return yield* run(); }
  finally {
    for (let i = into.length - 3; i >= base; i -= 3) (into[i] as Param).value = into[i + 1];
    into.length = base;
  }
}

/* The frame of an application of the compound procedure F to ARGS, pushed on the shadow stack. */
function enterFrame(f: SchClosure, args: SchemeValue[]) {
  const n = args.length, nReq = f.arity, nOpt = f.optional, hasRest = f.rest;
  if (n < nReq || (!hasRest && n > nReq + nOpt)) badCallArity(f, n, nReq, nOpt, hasRest);
  const frame = new Array(f.scope.size);
  frame[0] = f.env;
  for (let i = 0; i < nReq + nOpt; i++) frame[i + 1] = i < n ? args[i] : false;
  if (hasRest) frame[nReq + nOpt + 1] = n > nReq + nOpt ? listOf(args.slice(nReq + nOpt)) : NIL;
  if (SHADOW) {
    const t = sp; if (t > depthLimit) depthExceeded();
    const e = shadowSlot(t); e.proc = f; e.loc = site; e.frame = frame; e.scratchSize = 0; sp = t + 1;
  }
  return frame;
}
function* depthExceededG(): SchemeGen {
  const e = new SchemeError('recursion-depth', 'Recursion too deep', []);
  if (depthLimit > MAX_DEPTH) throw e;
  depthLimit = MAX_DEPTH + DEPTH_SLACK;
  try { return yield* signalG(e, false); } finally { depthLimit = MAX_DEPTH; }
}
/* A compound procedure whose body node is direct runs here, in a plain function (V8 optimises its
   loops, which it does not do inside a generator), through tail calls to such procedures, until the
   value, a tail call to anything else, or the end of the slice: the generator that called then yields.
   PREEMPT_DUE carries that last case to it. */
let preemptDue = false;
function runD(f: SchClosure, args: SchemeValue[], l: SrcLoc | null) {
  for (;;) {
    if (SHADOW) { site = l; siteProc = f; }
    const t = sp, frame = enterFrame(f, args);
    const r = (f.gbody as SchDNode)(frame);
    sp = t;
    if (!(r instanceof TailCall)) return r;
    const h = r.f;
    if (typeof h !== 'function' || (h as SchemeProcedure).gbody === undefined || !((h as SchemeProcedure).gbody as SchGNode).d) return r;
    if (tick()) { preemptDue = true; return r; }
    f = h as SchClosure; args = r.args; if (r.loc) l = r.loc;
  }
}
/* Apply F to ARGS in generator mode, running tail calls; LOC is the call site. */
function* applyG(f: SchemeValue, args: SchemeValue[], loc?: SrcLoc | null,
                 callerScope?: Scope | null, callerFrame?: SchFrame | null): SchemeGen {
  const s = sp; let l = loc === undefined ? (s === 1 ? null : site) : loc;
  // An explicitly cooperative direct-mode command can reuse the lazy generator bodies;
  // its ordinary synchronous entry stays direct, with no scheduler checks on calls.
  if (TS.liveEvaluation || tracedNames.size || !GEN && TS.canSuspend) return yield* applyLiveG(f, args, l, callerScope, callerFrame);
  try {
    for (;;) {
      let r: SchemeValue;
      if (typeof f === 'function') {
        const run = (f as SchemeProcedure).gbody as SchGNode | undefined;
        if (run !== undefined) {
          if (tick()) yield PREEMPT;
          if (SHADOW && sp > depthLimit) yield* depthExceededG();
          if (run.d) { r = runD(f as SchClosure, args, l); if (preemptDue) { preemptDue = false; yield PREEMPT; } }
          else {
            if (SHADOW) { site = l; siteProc = f; }
            const t = sp, frame = enterFrame(f as SchClosure, args);
            r = yield* run(frame);
            sp = t;
          }
        } else {
          if (SHADOW) { site = l; siteProc = f; }
          const p = f as SchemeProcedure, gen = primitiveGenerator(p);
          r = gen ? yield* gen(args) : p(args);
        }
      } else r = callProc(f, args);
      if (!(r instanceof TailCall)) return r;
      f = r.f; args = r.args; if (r.loc) l = r.loc;
    }
  } catch (e) { yield* unwoundG(e, s); }
}
/* The debugger hook (hooks.debugG, a generator function) sees a condition no handler took, once, on a
   thread the scheduler can hold; it returns {value} to continue a continuable condition, undefined
   to let the condition propagate, or throws (an Unwind to a restart). */
function* debugG(r: SchemeError | Raise, continuable: boolean): SchemeGen<{ value: SchemeValue } | undefined> {
  if (r.debugged || !canSuspendHere() || TS.unwinding || !hooks.debugG) return undefined;
  if (isPassive(r instanceof Raise ? r.obj : r)) return undefined;
  r.debugged = true;
  return yield* hooks.debugG(r, continuable);
}
function* unwoundG(e: unknown, s: number): SchemeGen<never> {
  e = hostCondition(e);
  if (e instanceof SchemeError) {
    if (!e.signalled) yield* signalG(e, false);
    rememberConditionStack(e);
    yield* debugG(e, false);
    if (handlers === null) e.signalled = false;
  } else if (e instanceof Raise) { rememberConditionStack(e); yield* debugG(e, false); }
  sp = s;
  throw e;
}
function* signalG(obj: SchemeValue, continuable: boolean): SchemeGen {
  const top = handlers;
  if (obj instanceof SchemeError) { obj.signalled = true; rememberConditionStack(obj); }
  if (top !== null) {
    const passive = isPassive(obj);
    const outerQuit = TS.handlingCommandQuit;
    if (isCommandQuit(obj)) TS.handlingCommandQuit = true;
    try {
      for (let n: SchHandler | null = top; n !== null; n = n.next) {
        if (passive && !n.js) continue;
        handlers = n.next;
        let v;
        try { v = n.js ? n.h(obj, continuable) : yield* applyG(n.h, [obj]); }
        catch (e) { if (e instanceof SchemeError || e instanceof Raise) e.signalled = true; throw e; }
        if (n.js && v === DECLINE) continue;
        if (continuable) return v;
        yield* signalG(err('Exception handler returned from a non-continuable raise of ' + (obj instanceof SchemeError ? errorMessage(obj) : write(obj)), obj), false);
      }
    } finally { handlers = top; TS.handlingCommandQuit = outerQuit; }
  }
  let r = obj as SchemeError | Raise;
  if (!(obj instanceof SchemeError)) { r = new Raise(obj, continuable); r.signalled = true; rememberConditionStack(r); }
  const d = yield* debugG(r, continuable);
  if (d !== undefined && continuable) return d.value;
  throw r;
}
function* establishG(rs: Restart[], tag: object, run: () => SchemeGen): SchemeGen {
  const saved = restarts, s = sp;
  let chain: SchRestartLink | null = saved;
  for (let i = rs.length - 1; i >= 0; i--) chain = { r: rs[i], next: chain };
  restarts = chain;
  try { return yield* run(); }
  catch (e) {
    if (!(e instanceof Unwind) || e.tag !== tag) throw e;
    sp = s; restarts = saved;
    const r = e.a as Restart;
    if (r.js) return (r.fn as (...args: SchemeValue[]) => SchemeValue)(...e.b);
    return yield* applyG(r.fn, e.b);
  } finally { restarts = saved; }
}
function* withRestartsG(specs: (Restart | SchemeRestartSpec)[], run: () => SchemeGen): SchemeGen {
  const tag = {};
  return yield* establishG(specs.map(s => s instanceof Restart ? s : new Restart(restartName(s.name), s.report, s.interactive, s.fn, tag, true)), tag, run);
}
function* unboundRefG(box: Box, name: string): SchemeGen {
  const tag = {};
  siteProc = null;
  const need = (v: SchemeValue) => { if (v === undefined) throw new SchemeError('wrong-number-of-arguments', name + ': the restart needs a value', []); return v; };
  return yield* establishG([
    new Restart(USE_VALUE, `Specify a value to use instead of ${name}.`, null, (v: SchemeValue) => need(v), tag, true),
    new Restart(STORE_VALUE, `Define ${name} to a given value.`, null, (v: SchemeValue) => { box.value = need(v); return v; }, tag, true),
  ], tag, function* () { return yield* signalG(new SchemeError('unbound-variable', `Unbound variable: ${name}`, [intern(name)]), false); });
}

/* ---------- the compiler, generator mode ---------- */
function compG(x: SchemeValue, scope: Scope | null, tail: boolean): SchGNode {
  if (isId(x)) { if (isKeyword(baseName(x))) return D1(K(baseName(x))); return compRefG(x, scope); }
  if (!(x instanceof Pair)) return D1(K(constantValue(x)));
  const outer = compiling; if (x instanceof ReadPair) compiling = x;
  const loc = livePass?.instrument ? pairLocation(x) : undefined;
  const exp = compiledExpansion(x, scope);
  const sf = exp ? null : special(scope, x.car);
  const c = exp ? compG(exp.form, scope, tail) : sf ? compSpecialG(sf, x, scope, tail) : compCallG(x, scope, tail);
  compiling = outer;
  return loc && sf !== 'break' ? stepNode(c, loc, scope) : c;
}
function compRefG(id: SchemeValue, scope: Scope | null): SchGNode {
  const d = compRef(id, scope);
  if (lookup(scope, id)) return D1(d);
  const name = (baseName(id) as Sym).name, box = variableBox(id);
  /* A box with an accessor (a magic variable) is read only at run time. */
  const desc = Object.getOwnPropertyDescriptor(box, 'value');
  if (desc && desc.get) return D1(d);
  if (box.value !== undefined) { const c = D1(d); c.gbox = box; return c; }
  const c = function* () { const v = box.value; return v !== undefined ? v : yield* unboundRefG(box, name); };
  c.box = box; c.vname = name;
  return c;
}
function compSetG(id: SchemeValue, vc: SchGNode, scope: Scope | null, define: boolean, doc: string | null = null): SchGNode {
  const st = compStore(id, scope, define, doc);
  if (vc.d) return D1(env => st(env, vc(env)));
  return function* (env) { return st(env, yield* vc(env)); };
}
function bodyG(forms: SchemeValue, scope: Scope | null, tail: boolean): SchGNode {
  return compileBody(forms, scope, tail, compG, sequenceG, livePass?.instrument ? stepNode : undefined);
}
function sequenceG(compiled: SchGNode[]): SchGNode {
  if (!compiled.length) return D1(K(UNSPEC));
  if (compiled.length === 1) return compiled[0];
  const n = compiled.length - 1;
  if (compiled.every(c => c.d)) return D1(env => { for (let i = 0; i < n; i++) compiled[i](env); return compiled[n](env); });
  return function* (env) {
    for (let i = 0; i < n; i++) { const c = compiled[i]; if (c.d) c(env); else yield* c(env); }
    const c = compiled[n]; return c.d ? c(env) : yield* c(env);
  };
}
function compCallG(form: Pair, scope: Scope | null, tail: boolean): SchGNode {
  const fc = compG(form.car, scope, false);
  const argcs = arr(form.cdr).map(a => compG(a, scope, false));
  const n = argcs.length, loc = pairLocation(form) || null;
  const argsD = argcs.every(c => c.d);
  const cooperative = livePass?.cooperative, instrumented = livePass?.instrument;
  const lexical = cooperative ? stepScope(scope) : undefined;
  const liveTail = cooperative && !instrumented && loc !== null;
  if (fc.d && argsD) {
    if (tail) {
      const [a0, a1, a2] = argcs;
      if (liveTail) {
        if (n === 0) return D1(env => new LiveTailCall(fc(env), [], loc, lexical ?? null, env));
        if (n === 1) return D1(env => new LiveTailCall(fc(env), [a0(env)], loc, lexical ?? null, env));
        if (n === 2) return D1(env => new LiveTailCall(fc(env), [a0(env), a1(env)], loc, lexical ?? null, env));
        if (n === 3) return D1(env => new LiveTailCall(fc(env), [a0(env), a1(env), a2(env)], loc, lexical ?? null, env));
        return D1(env => { const f = fc(env), args = []; for (const c of argcs) args.push(c(env)); return new LiveTailCall(f, args, loc, lexical ?? null, env); });
      }
      if (n === 0) return D1(env => new TailCall(fc(env), [], loc));
      if (n === 1) return D1(env => new TailCall(fc(env), [a0(env)], loc));
      if (n === 2) return D1(env => new TailCall(fc(env), [a0(env), a1(env)], loc));
      if (n === 3) return D1(env => new TailCall(fc(env), [a0(env), a1(env), a2(env)], loc));
      return D1(env => { const f = fc(env), args = []; for (let i = 0; i < n; i++) args.push(argcs[i](env)); return new TailCall(f, args, loc); });
    }
    const box = cooperative ? undefined : fc.gbox;
    if (box !== undefined && isPrimitive(box.value)) {
      // An inlined synchronous primitive can be rebound. An already compiled
      // caller still uses its synchronous entry until that caller is recompiled.
      const call = makeCall(loc);
      const [a0, a1, a2] = argcs;
      if (n === 0) return D1(env => call(box.value, []));
      if (n === 1) return D1(env => call(box.value, [a0(env)]));
      if (n === 2) return D1(env => call(box.value, [a0(env), a1(env)]));
      if (n === 3) return D1(env => call(box.value, [a0(env), a1(env), a2(env)]));
      return D1(env => { const f = box.value, args = []; for (const c of argcs) args.push(c(env)); return call(f, args); });
    }
  }
  const hbox = fc.box, hname = fc.vname;
  const [c0, c1, c2] = argcs;
  return function* (env) {
    let f: SchemeValue;
    if (hbox !== undefined) { f = hbox.value; if (f === undefined) f = yield* unboundRefG(hbox, hname as string); }
    else f = fc.d ? fc(env) : yield* fc(env);
    /* Argument arrays are literals where they can be: a filled new Array(n) is holey and slow. */
    let args: SchemeValue[];
    if (n === 0) args = [];
    else if (n === 1) args = [c0.d ? c0(env) : yield* c0(env)];
    else if (n === 2) args = [c0.d ? c0(env) : yield* c0(env), c1.d ? c1(env) : yield* c1(env)];
    else if (n === 3) args = [c0.d ? c0(env) : yield* c0(env), c1.d ? c1(env) : yield* c1(env), c2.d ? c2(env) : yield* c2(env)];
    else { args = []; for (let i = 0; i < n; i++) { const c = argcs[i]; args.push(c.d ? c(env) : yield* c(env)); } }
    if (cooperative) {
      // A plain caller can acquire a stepper while a callee is stopped. Its next call site
      // is a safe source boundary without wrapping all the ordinary caller's nodes.
      const stepper = !tail && !instrumented && loc ? activeStepper() : null;
      if (stepper && loc && stepper.wants(loc)) yield* pauseLive(stepper, 'step', loc, lexical ?? null, env);
      if (tail) return liveTail ? new LiveTailCall(f, args, loc, lexical ?? null, env) : new TailCall(f, args, loc);
      const value = yield* applyLiveG(f, args, loc, lexical, env);
      // When stepping out, stop on return even if the plain caller only has a literal left.
      const resumed = !instrumented && loc ? activeStepper() : null;
      if (resumed?.mode === 'out' && loc && resumed.wants(loc))
        yield* pauseLive(resumed, 'step', loc, lexical ?? null, env);
      return value;
    }
    if (tail) return new TailCall(f, args, loc);
    /* applyG, inlined: one generator per call instead of two. */
    const s = sp; let l = loc;
    try {
      for (;;) {
        let r: SchemeValue;
        if (typeof f === 'function') {
          const run = (f as SchemeProcedure).gbody as SchGNode | undefined;
          if (run !== undefined) {
            if (tick()) yield PREEMPT;
            if (SHADOW && sp > depthLimit) yield* depthExceededG();
            if (run.d) { r = runD(f as SchClosure, args, l); if (preemptDue) { preemptDue = false; yield PREEMPT; } }
            else {
              if (SHADOW) { site = l; siteProc = f; }
              const t = sp, frame = enterFrame(f as SchClosure, args);
              r = yield* run(frame);
              sp = t;
            }
          } else {
            if (SHADOW) { site = l; siteProc = f; }
            const p = f as SchemeProcedure, gen = primitiveGenerator(p);
            r = gen ? yield* gen(args) : p(args);
          }
        } else r = callProc(f, args);
        if (!(r instanceof TailCall)) return r;
        f = r.f; args = r.args; if (r.loc) l = r.loc;
      }
    } catch (e) { yield* unwoundG(e, s); }
  };
}
function mapG(c: SchGNode, f: (v: SchemeValue) => SchemeValue): SchGNode { if (c.d) return D1(env => f(c(env))); return function* (env) { return f(yield* c(env)); }; }
function qqG(x: SchemeValue, scope: Scope | null, depth: number): SchGNode {
  if (x instanceof Pair) {
    const head = isId(x.car) && x.cdr instanceof Pair ? baseName(x.car) : null;
    if (head === S.unquote && depth === 1) return compG((x.cdr as Pair).car, scope, false);
    if (head === S.quasiquote || head === S.unquote || head === S['unquote-splicing'] && depth > 1)
      return mapG(qqG(x.cdr, scope, head === S.quasiquote ? depth + 1 : depth - 1), v => new Pair(head, v));
    const parts: { splice: boolean; c: SchGNode }[] = []; let c: SchemeValue = x;
    while (c instanceof Pair) {
      if (isId(c.car) && c.cdr instanceof Pair && baseName(c.car) === S.unquote) break;
      const item = c.car;
      if (item instanceof Pair && isId(item.car) && baseName(item.car) === S['unquote-splicing'] && depth === 1) parts.push({ splice: true, c: compG((item.cdr as Pair).car, scope, false) });
      else parts.push({ splice: false, c: qqG(item, scope, depth) });
      c = c.cdr;
    }
    const tailc = c === NIL ? D1(K(NIL)) : qqG(c, scope, depth);
    const build = (vals: SchemeValue[], t: SchemeValue) => {
      let r = t;
      for (let i = parts.length - 1; i >= 0; i--) {
        if (!parts[i].splice) r = new Pair(vals[i], r);
        else { const items = arr(vals[i]); for (let j = items.length - 1; j >= 0; j--) r = new Pair(items[j], r); }
      }
      return r;
    };
    if (tailc.d && parts.every(p => p.c.d)) return D1(env => build(parts.map(p => p.c(env)), tailc(env)));
    return function* (env) {
      const vals = new Array(parts.length);
      for (let i = 0; i < parts.length; i++) { const c = parts[i].c; vals[i] = c.d ? c(env) : yield* c(env); }
      return build(vals, tailc.d ? tailc(env) : yield* tailc(env));
    };
  }
  if (Array.isArray(x)) return mapG(qqG(listOf(x), scope, depth), arr);
  return D1(K(strip(x)));
}
const bindingsOf = (a: SchemeValue) => arr(a).map(b => b instanceof Pair ? [b.car, b.cdr === NIL ? false : (b.cdr as Pair).car] : [b, false]);
function compSpecialG(name: string, x: Pair, scope: Scope | null, tail: boolean): SchGNode {
  if (scope && name.startsWith('define')) redefine(x, scope, name);
  const a = arr(x.cdr);
  const need = (n: number, msg?: string) => { if (a.length < n) throw new SchemeError('syntax-error', `${name}: ${msg || 'too few forms'} in ${write(strip(x))}`); };
  switch (name) {
    case 'quote': need(1); return D1(K(compiledQuote(x, a[0])));
    case 'break': {
      noteBreak(a);
      const loc = pairLocation(x) ?? null, lexical = stepScope(scope);
      return function* (env) {
        const stepper = breakpointStepper();
        if (stepper) yield* pauseLive(stepper, 'break', loc, lexical, env);
        return UNSPEC;
      };
    }
    case 'quasiquote': need(1); return qqG(a[0], scope, 1);
    case 'if': {
      need(2);
      const c = compG(a[0], scope, false), t = compG(a[1], scope, tail), e = a.length > 2 ? compG(a[2], scope, tail) : D1(K(UNSPEC));
      if (c.d && t.d && e.d) return D1(env => c(env) !== false ? t(env) : e(env));
      return function* (env) { return (c.d ? c(env) : yield* c(env)) !== false ? (t.d ? t(env) : yield* t(env)) : (e.d ? e(env) : yield* e(env)); };
    }
    case 'define': {
      need(1);
      const target = a[0];
      if (target instanceof Pair) {
        let nameSpec = target.car, params = target.cdr, bodyForms = (x.cdr as Pair).cdr;
        while (nameSpec instanceof Pair) { bodyForms = list(new Pair(S.lambda, new Pair(params, bodyForms))); params = nameSpec.cdr; nameSpec = nameSpec.car; }
        const lam = makeLambda(params, bodyForms, scope, baseName(nameSpec as SchId).name, pairLocation(x), true);
        return D1(compSet(nameSpec, lam, scope, true));
      }
      if (!isId(target)) throw new SchemeError('syntax-error', 'define: bad target ' + write(strip(target)));
      if (a.length === 1) return D1(compSet(target, K(UNSPEC), scope, true));
      let valForm = a[1], doc: string | null = null;
      if (typeof valForm === 'string' && a.length > 2) { doc = valForm; valForm = a[2]; }
      return compSetG(target, compG(valForm, scope, false), scope, true, doc);
    }
    case 'set!': need(2); return compSetG(a[0], compG(a[1], scope, false), scope, false);
    case 'lambda': need(1); return D1(makeLambda(a[0], (x.cdr as Pair).cdr, scope, null, pairLocation(x), true));
    case 'named-lambda': { need(1); const spec = a[0] as Pair; return D1(makeLambda(spec.cdr, (x.cdr as Pair).cdr, scope, baseName(spec.car as SchId).name, pairLocation(x), true)); }
    case 'begin': return bodyG(x.cdr, scope, tail);
    case 'let': {
      need(1);
      if (isId(a[0])) {
        const nm = a[0], bindings = arr(a[1]).map(b => b instanceof Pair ? [b.car, b.cdr === NIL ? UNSPEC : (b.cdr as Pair).car] : [b, UNSPEC]);
        const loopScope = new Scope(scope, [nm]);
        const lam = makeLambda(listOf(bindings.map(b => b[0])), ((x.cdr as Pair).cdr as Pair).cdr, loopScope, baseName(nm).name, pairLocation(x), true);
        const inits = bindings.map(b => compG(b[1] === UNSPEC ? false : b[1], scope, false));
        const n = inits.length;
        const lexical = livePass?.cooperative ? stepScope(scope) : undefined;
        if (tail && inits.every(c => c.d)) return D1(env => { const frame: SchFrame = [env, null]; const f = lam(frame); frame[1] = f; const args = []; for (let i = 0; i < n; i++) args.push(inits[i](env)); return new TailCall(f, args); });
        return function* (env) {
          const frame: SchFrame = [env, null]; const f = lam(frame); frame[1] = f;
          const args = [];
          for (let i = 0; i < n; i++) { const c = inits[i]; args.push(c.d ? c(env) : yield* c(env)); }
          return tail ? new TailCall(f, args) : yield* applyG(f, args, undefined, lexical, env);
        };
      }
      const bindings = bindingsOf(a[0]);
      const inits = bindings.map(b => compG(b[1], scope, false));
      const inner = new Scope(scope, bindings.map(b => b[0]));
      const run = bodyG((x.cdr as Pair).cdr, inner, tail);
      const n = inits.length;
      if (run.d && inits.every(c => c.d)) return D1(env => { const frame = new Array(inner.size); frame[0] = env; for (let i = 0; i < n; i++) frame[i + 1] = inits[i](env); return run(frame); });
      return function* (env) {
        const frame = new Array(inner.size); frame[0] = env;
        for (let i = 0; i < n; i++) { const c = inits[i]; frame[i + 1] = c.d ? c(env) : yield* c(env); }
        return run.d ? run(frame) : yield* run(frame);
      };
    }
    case 'let*': {
      need(1);
      const { first, inner, steps } = letStar(a[0], scope, (init, at) => compG(init, at, false));
      const run = bodyG((x.cdr as Pair).cdr, inner, tail);
      if (run.d && steps.every(s => s[1].d)) return D1(env => { const frame = new Array(first.size); frame[0] = env; for (const [slot, ic] of steps) frame[slot] = ic(frame); return run(frame); });
      return function* (env) {
        const frame = new Array(first.size); frame[0] = env;
        for (const [slot, ic] of steps) frame[slot] = ic.d ? ic(frame) : yield* ic(frame);
        return run.d ? run(frame) : yield* run(frame);
      };
    }
    case 'letrec': case 'letrec*': {
      need(1);
      const bindings = arr(a[0]).map(b => [(b as Pair).car, (b as Pair).cdr === NIL ? false : ((b as Pair).cdr as Pair).car]);
      const inner = new Scope(scope, bindings.map(b => b[0]));
      const names = bindings.map(([id]) => baseName(id as SchId).name);
      const inits = bindings.map(([, init]) => compG(init, inner, false));
      const run = bodyG((x.cdr as Pair).cdr, inner, tail);
      const nameIt = (v: SchemeValue, i: number) => typeof v === 'function' ? bindName(v as SchemeProcedure, names[i]) : v;
      if (run.d && inits.every(c => c.d)) return D1(env => { const frame = new Array(inner.size); frame[0] = env; for (let i = 0; i < inits.length; i++) frame[i + 1] = nameIt(inits[i](frame), i); return run(frame); });
      return function* (env) {
        const frame = new Array(inner.size); frame[0] = env;
        for (let i = 0; i < inits.length; i++) { const c = inits[i]; frame[i + 1] = nameIt(c.d ? c(frame) : yield* c(frame), i); }
        return run.d ? run(frame) : yield* run(frame);
      };
    }
    case 'cond': {
      const clauses = a.map(cl => {
        const c = arr(cl);
        if (auxiliary(c[0], scope, S.else)) return { els: bodyG((cl as Pair).cdr, scope, tail) };
        if (c.length > 1 && auxiliary(c[1], scope, S['=>'])) return { test: compG(c[0], scope, false), arrow: compG(c[2], scope, false) };
        return { test: compG(c[0], scope, false), run: c.length > 1 ? bodyG((cl as Pair).cdr, scope, tail) : null };
      });
      const allD = clauses.every(cl => (!cl.els || cl.els.d) && (!cl.test || cl.test.d) && (!cl.run || cl.run.d) && !cl.arrow);
      if (allD) {
        // Keep the unconditional arm out of the test loop. The other arms have
        // identical layout (test, run); a successful test-only arm returns its value.
        const end = clauses.findIndex(cl => cl.els);
        const n = end < 0 ? clauses.length : end;
        const fallback = end < 0 ? K(UNSPEC) : clauses[end].els!;
        return D1(env => {
          for (let i = 0; i < n; i++) {
            const cl = clauses[i], v = cl.test!(env);
            if (v !== false) return cl.run ? cl.run(env) : v;
          }
          return fallback(env);
        });
      }
      const lexical = livePass?.cooperative ? stepScope(scope) : undefined;
      return function* (env) {
        for (const cl of clauses) {
          if (cl.els) return cl.els.d ? cl.els(env) : yield* cl.els(env);
          const v = cl.test.d ? cl.test(env) : yield* cl.test(env);
          if (v !== false) {
            if (cl.arrow) { const f = cl.arrow.d ? cl.arrow(env) : yield* cl.arrow(env); return tail ? new TailCall(f, [v]) : yield* applyG(f, [v], undefined, lexical, env); }
            return cl.run ? (cl.run.d ? cl.run(env) : yield* cl.run(env)) : v;
          }
        }
        return UNSPEC;
      };
    }
    case 'case': {
      need(1);
      const keyc = compG(a[0], scope, false);
      const clauses = a.slice(1).map(cl => {
        const c = arr(cl);
        const els = auxiliary(c[0], scope, S.else);
        const data = els ? null : arr(strip(c[0]));
        if (c.length > 1 && auxiliary(c[1], scope, S['=>'])) return { els, data, arrow: compG(c[2], scope, false) };
        return { els, data, run: bodyG((cl as Pair).cdr, scope, tail) };
      });
      const hit = (cl: (typeof clauses)[number], k: SchemeValue) => cl.els || cl.data!.some(d => eqv(d, k));
      if (keyc.d && clauses.every(cl => !cl.arrow && cl.run.d)) return D1(env => { const k = keyc(env); for (const cl of clauses) if (hit(cl, k)) return cl.run!(env); return UNSPEC; });
      const lexical = livePass?.cooperative ? stepScope(scope) : undefined;
      return function* (env) {
        const k = keyc.d ? keyc(env) : yield* keyc(env);
        for (const cl of clauses) {
          if (hit(cl, k)) {
            if (cl.arrow) { const f = cl.arrow.d ? cl.arrow(env) : yield* cl.arrow(env); return tail ? new TailCall(f, [k]) : yield* applyG(f, [k], undefined, lexical, env); }
            return cl.run.d ? cl.run(env) : yield* cl.run(env);
          }
        }
        return UNSPEC;
      };
    }
    case 'and': {
      if (!a.length) return D1(K(true));
      const cs = a.map((e, i) => compG(e, scope, tail && i === a.length - 1));
      if (cs.every(c => c.d)) return D1(env => { let v: SchemeValue = true; for (let i = 0; i < cs.length; i++) { v = cs[i](env); if (v === false) return false; } return v; });
      return function* (env) { let v: SchemeValue = true; for (let i = 0; i < cs.length; i++) { const c = cs[i]; v = c.d ? c(env) : yield* c(env); if (v === false) return false; } return v; };
    }
    case 'or': {
      if (!a.length) return D1(K(false));
      const cs = a.map((e, i) => compG(e, scope, tail && i === a.length - 1));
      if (cs.every(c => c.d)) return D1(env => { for (let i = 0; i < cs.length; i++) { const v = cs[i](env); if (v !== false) return v; } return false; });
      return function* (env) { for (let i = 0; i < cs.length; i++) { const c = cs[i]; const v = c.d ? c(env) : yield* c(env); if (v !== false) return v; } return false; };
    }
    case 'when': case 'unless': {
      need(1);
      const c = compG(a[0], scope, false), run = bodyG((x.cdr as Pair).cdr, scope, tail), want = name === 'when';
      if (c.d && run.d) return D1(env => (c(env) !== false) === want ? run(env) : UNSPEC);
      return function* (env) { return ((c.d ? c(env) : yield* c(env)) !== false) === want ? (run.d ? run(env) : yield* run(env)) : UNSPEC; };
    }
    case 'do': {
      need(2);
      const checkpoint = livePass?.cooperative ? liveTick : tick;
      const specs = arr(a[0]).map(s => { const ss = arr(s); return { id: ss[0], init: ss[1], step: ss.length > 2 ? ss[2] : null }; });
      const inner = new Scope(scope, specs.map(s => s.id));
      const inits = specs.map(s => compG(s.init, scope, false));
      const steps = specs.map(s => s.step === null ? null : compG(s.step, inner, false));
      const endSpec = arr(a[1]);
      const test = compG(endSpec[0], inner, false), result = bodyG((a[1] as Pair).cdr, inner, tail);
      const cmds = bodyG(((x.cdr as Pair).cdr as Pair).cdr, inner, false);
      if (test.d && result.d && cmds.d && steps.every(c => c === null || c.d)) {
        /* Every part is direct: the loop runs in a plain function until it ends or the slice is over. */
        const loop = (frame: SchFrame, env: SchFrame | null, out: SchemeValue[]): SchFrame | null => {
          for (;;) {
            if (test(frame) !== false) { out[0] = result(frame); return null; }
            cmds(frame);
            const next = new Array(inner.size); next[0] = env;
            for (let i = 0; i < steps.length; i++) next[i + 1] = steps[i] ? steps[i]!(frame) : frame[i + 1];
            frame = next;
            if (checkpoint()) return frame;   // here, so that no test runs twice
          }
        };
        return function* (env) {
          let frame: SchFrame | null = new Array(inner.size); frame[0] = env;
          for (let i = 0; i < inits.length; i++) { const c = inits[i]; frame[i + 1] = c.d ? c(env) : yield* c(env); }
          const out: SchemeValue[] = [UNSPEC];
          while ((frame = loop(frame, env, out)) !== null) { yield PREEMPT; checkInterrupt(); }
          return out[0];
        };
      }
      return function* (env) {
        let frame = new Array(inner.size); frame[0] = env;
        for (let i = 0; i < inits.length; i++) { const c = inits[i]; frame[i + 1] = c.d ? c(env) : yield* c(env); }
        for (;;) {
          if ((test.d ? test(frame) : yield* test(frame)) !== false) return result.d ? result(frame) : yield* result(frame);
          if (checkpoint()) { yield PREEMPT; checkInterrupt(); }
          if (cmds.d) cmds(frame); else yield* cmds(frame);
          const next = new Array(inner.size); next[0] = env;
          for (let i = 0; i < steps.length; i++) { const c = steps[i]; next[i + 1] = c === null ? frame[i + 1] : c.d ? c(frame) : yield* c(frame); }
          frame = next;
        }
      };
    }
    case 'define-syntax': case 'let-syntax': case 'letrec-syntax': {
      if (name === 'define-syntax') {
        need(2);
        const id = a[0], spec = a[1];
        if (replayMacro(x, scope, id)) return D1(K(baseName(id)));
        let m: SchMacro;
        if (spec instanceof Pair && isId(spec.car) && baseName(spec.car) === S['syntax-rules']) m = definedRules(x, spec, scope);
        else m = transformer(scope, (own, frame) => syncNode(compG(spec, own, false), frame));
        installMacro(x, scope, id, m);
        return D1(K(baseName(id)));
      }
      const inner = new Scope(scope, []); inner.macros = new Map();
      for (const b of arr(a[0])) { const bb = arr(b); inner.macros.set(bb[0], parseRules(bb[1], name === 'letrec-syntax' ? inner : scope)); }
      const run = bodyG((x.cdr as Pair).cdr, inner, tail);
      if (run.d) return D1(env => run([env]));
      return function* (env) { return yield* run([env]); };
    }
    case 'define-macro': {
      need(2);
      const target = a[0];
      const nameId = target instanceof Pair ? target.car : target;
      if (replayMacro(x, scope, nameId)) return D1(K(baseName(nameId)));
      const m = transformer(scope, (own, frame) => target instanceof Pair
        ? makeLambda(target.cdr, (x.cdr as Pair).cdr, own, baseName(nameId as SchId).name, pairLocation(x), true)(frame) : syncNode(compG(a[1], own, false), frame));
      installMacro(x, scope, nameId, m);
      return D1(K(baseName(nameId)));
    }
    case 'parameterize': {
      need(1);
      const bs = arr(a[0]).map(b => { const bb = arr(b); return [compG(bb[0], scope, false), compG(bb[1], scope, false)]; });
      const run = bodyG((x.cdr as Pair).cdr, scope, false);
      return function* (env) {
        const ps: [Param, SchemeValue][] = [];
        for (const [pc, vc] of bs) {
          const p = pc.d ? pc(env) : yield* pc(env);
          if (!(p instanceof Param)) throw typeErr('parameter', p, 'parameterize');
          const v = vc.d ? vc(env) : yield* vc(env);
          ps.push([p, p.converter ? yield* applyG(p.converter, [v]) : v]);
        }
        const dyn = TS.dyn, base = dyn.length;
        try {
          for (const [p, v] of ps) { dyn.push(p, p.value, v); p.value = v; }
          return run.d ? run(env) : yield* run(env);
        }
        finally { for (let i = dyn.length - 3; i >= base; i -= 3) (dyn[i] as Param).value = dyn[i + 1]; dyn.length = base; }
      };
    }
    case 'guard': {
      need(2);
      const spec = a[0] as Pair, v = spec.car;
      const inner = new Scope(scope, [v]);
      const cls = arr(spec.cdr).map(cl => {
        const c = arr(cl);
        if (auxiliary(c[0], inner, S.else)) return { test: null, run: bodyG((cl as Pair).cdr, inner, false) };
        if (c.length > 2 && auxiliary(c[1], inner, S['=>'])) return { test: compG(c[0], inner, false), arrow: compG(c[2], inner, false) };
        return { test: compG(c[0], inner, false), run: c.length > 1 ? bodyG((cl as Pair).cdr, inner, false) : null };
      });
      const run = bodyG((x.cdr as Pair).cdr, scope, false);
      return function* (env) {
        const tag = {};
        /* The clause tests run in the handler, where the condition was raised, so they cannot hold the thread. */
        const choose = (obj: SchemeValue): [number, SchemeValue] | null => {
          if (isPassive(obj)) return null;
          const frame = [env, obj];
          for (let i = 0; i < cls.length; i++) { const t = cls[i].test; if (!t) return [i, true]; const tv = syncNode(t, frame); if (tv !== false) return [i, tv]; }
          return null;
        };
        const saved = handlers, s = sp;
        handlers = { h: obj => { const c = choose(obj); if (!c) return DECLINE; throw new Unwind(tag, obj, c); }, js: true, next: saved };
        let obj: SchemeValue, c: SchemeValue[] | null;
        try { return run.d ? run(env) : yield* run(env); }
        catch (thrown) {
          const e = hostCondition(thrown);
          if (e instanceof Unwind && e.tag === tag) { obj = e.a; c = e.b; }
          else if (e instanceof Interrupt || e instanceof Escape || e instanceof Unwind || ((e instanceof SchemeError || e instanceof Raise) && e.signalled)) throw e;
          else if (e instanceof RangeError) {
            handlers = saved;
            obj = new SchemeError('recursion-depth', `Recursion too deep: the JavaScript stack ran out at depth ${Math.max(0, sp - 1)}`, []);
            sp = s;
            c = choose(obj);
            if (!c) throw e;
          } else if (e instanceof SchemeError) {
            try { yield* signalG(e, false); } catch (e2) { if (e2 instanceof Unwind && e2.tag === tag) { obj = e2.a; c = e2.b; } else throw e2; }
          } else {
            handlers = saved; sp = s;
            obj = e instanceof Raise ? e.obj : e;
            c = choose(obj);
            if (!c) throw e;
          }
        } finally { handlers = saved; }
        sp = s;
        const frame = [env, obj], cl = cls[c![0] as number];
        if (cl.arrow) return yield* applyG(cl.arrow.d ? cl.arrow(frame) : yield* cl.arrow(frame), [c![1]]);
        return cl.run ? (cl.run.d ? cl.run(frame) : yield* cl.run(frame)) : c![1];
      };
    }
    case 'define-record-type': {
      need(3);
      const typeName = a[0] instanceof Pair ? a[0].car : a[0];
      let printerc = null;
      if (a[0] instanceof Pair) { const o = arr(a[0].cdr); for (let i = 0; i + 1 < o.length; i += 2) if (isId(o[i]) && baseName(o[i] as SchId).name === ':printer') printerc = compG(o[i + 1], scope, false); }
      const ctorSpec = a[1], predName = a[2], fields = a.slice(3).map(f => arr(f));
      const fieldNames = fields.map(f => baseName(f[0] as SchId));
      const rt = compiledRecord(x, baseName(typeName as SchId).name, fieldNames.map(s => s.name));
      const tag = <F extends SchemeProcedure>(f: F) => { f.recordType = rt; return f; };
      const defs: [SchemeValue, SchNode][] = [];
      defs.push([typeName, K(rt)]);
      if (ctorSpec instanceof Pair) {
        const ctorName = ctorSpec.car, ctorFields = arr(ctorSpec.cdr).map(baseName);
        const idx = ctorFields.map(f => fieldNames.indexOf(f as Sym));
        defs.push([ctorName, K(tag(named(arity(args => { const r = schemeRecord(rt, new Array(fieldNames.length).fill(false)); idx.forEach((k, i) => { r.fields[k] = args[i]; }); return r; }, idx.length), baseName(ctorName as SchId).name)))]);
      } else if (isId(ctorSpec)) defs.push([ctorSpec, K(tag(named(args => schemeRecord(rt, [...args]), baseName(ctorSpec).name)))]);
      if (predName !== false) defs.push([predName, K(tag(named(arity(args => args[0] instanceof Record && args[0].type === rt, 1), baseName(predName as SchId).name)))]);
      fields.forEach((f, k) => {
        if (f[1]) defs.push([f[1], K(tag(named(arity(args => { if (!(args[0] instanceof Record) || args[0].type !== rt) throw typeErr(rt.name, args[0], baseName(f[1] as SchId).name); return args[0].fields[k]; }, 1), baseName(f[1] as SchId).name)))]);
        if (f[2]) defs.push([f[2], K(tag(named(arity(args => { if (!(args[0] instanceof Record) || args[0].type !== rt) throw typeErr(rt.name, args[0], baseName(f[2] as SchId).name); args[0].fields[k] = args[1]; return UNSPEC; }, 2), baseName(f[2] as SchId).name)))]);
      });
      const setters = defs.map(([id, vc]) => compSet(id, vc, scope, true));
      return D1(env => { if (printerc) rt.printer = syncNode(printerc, env); for (const s of setters) s(env); return baseName(typeName); });
    }
    case 'let-values': case 'receive': case 'define-values': {
      if (name === 'receive') {
        need(2);
        const formals = parseParams(a[0]), prodc = compG(a[1], scope, false);
        const inner = new Scope(scope, formalIds(formals));
        const run = bodyG(((x.cdr as Pair).cdr as Pair).cdr, inner, tail);
        return function* (env) {
          const v = prodc.d ? prodc(env) : yield* prodc(env);
          const vals = takeValues(v, formals) ?? (yield* signalG(valuesError(v, formals, name), false), []);
          const frame = new Array(inner.size); frame[0] = env;
          for (let i = 0; i < vals.length; i++) frame[i + 1] = vals[i];
          return run.d ? run(frame) : yield* run(frame);
        };
      }
      if (name === 'define-values') {
        need(2);
        const formals = parseParams(a[0]), prodc = compG(a[1], scope, false);
        const store = compValuesStore(formals, scope);
        return function* (env) {
          const v = prodc.d ? prodc(env) : yield* prodc(env);
          return store(env, takeValues(v, formals) ?? (yield* signalG(valuesError(v, formals, name), false), []));
        };
      }
      need(1);
      const bs = arr(a[0]).map(b => { const bb = arr(b); return { formals: parseParams(bb[0]), prod: compG(bb[1], scope, false) }; });
      const inner = new Scope(scope, bs.flatMap(b => formalIds(b.formals)));
      const run = bodyG((x.cdr as Pair).cdr, inner, tail);
      return function* (env) {
        const frame = new Array(inner.size); frame[0] = env; let k = 1;
        for (const b of bs) {
          const v = b.prod.d ? b.prod(env) : yield* b.prod(env);
          for (const x of takeValues(v, b.formals) ?? (yield* signalG(valuesError(v, b.formals, name), false), [])) frame[k++] = x;
        }
        return run.d ? run(frame) : yield* run(frame);
      };
    }
    case 'assert': {
      need(1);
      const c = compG(a[0], scope, false); const src = write(strip(a[0]));
      return function* (env) { if ((c.d ? c(env) : yield* c(env)) === false) { siteProc = null; yield* signalG(new SchemeError('assertion-failed', 'Assertion failed: ' + src), false); } return true; };
    }
    case 'delay': {
      if (scope) scope.frameMayEscape = true;
      need(1);
      const c = compG(a[0], scope, false);
      return D1(env => {
        let done = false, v: SchemeValue;
        const memo = (result: SchemeValue) => { if (!done) { v = result; done = true; } return v; };
        const p = () => done ? v : memo(syncNode(c, env));
        p.isPromise = true;
        p.gen = function* () { return done ? v : memo(c.d ? c(env) : yield* c(env)); };
        return p;
      });
    }
    case 'case-lambda': {
      const clauses = a.map(cl => makeLambda((cl as Pair).car, (cl as Pair).cdr, scope, null, pairLocation(cl as Pair) || pairLocation(x), true));
      return D1(env => {
        const fs = clauses.map(c => c(env));
        const pick = (args: SchemeValue[]) => { for (const g of fs) if (args.length === g.arity || (g.rest && args.length >= g.arity) || (args.length >= g.arity && args.length <= g.arity + (g.optional || 0))) return g; throw new SchemeError('wrong-number-of-arguments', 'case-lambda: no clause for ' + args.length + ' arguments'); };
        const f = (args: SchemeValue[]) => pick(args)(args);
        f.gen = function* (args: SchemeValue[]) { return yield* applyG(pick(args), args); };
        f.slicesCalls = true;
        return f;
      });
    }
    case 'the-environment': if (scope) scope.frameMayEscape = true; return D1(scope ? env => new Environment(scope, env) : K(GLOBAL_ENV));
    case 'include': case 'include-ci': return bodyG(compiledInclude(x, a, name === 'include-ci'), scope, tail);
  }
  throw new SchemeError('syntax-error', 'Unknown special form ' + name);
}

const gdoc = new Map();
/* Host hooks: output(string) for the console port, errorOutput(string) for current-error-port,
   isQuit(condition), readFile(path) -> string or null for load/include/require, and
   restartArgs(restart) -> array for invoke-restart-interactively. */
const hooks: SchHooks = { isQuit: null, output: null, errorOutput: null, readFile: null, modules: null, restartArgs: null, threadSwitch: null, debugG: null };

/* ---------- evaluation entry points ---------- */
let steps = 0;
/* The innermost form read from a source that is being compiled. */
let compiling: ReadPair | null = null;
/* Run BUILD, which compiles a form. An error in the form itself tells where that is; it is no failure of
   the call noted last, unless that is the eval which was given a form without a place. An error a macro's
   procedure raised has the stack of its call already. */
function compiled<T>(build: () => T): T {
  const outer = compiling, by = siteProc, at = site;
  compiling = null;
  try { return build(); }
  catch (e) {
    if (!(e instanceof SchemeError) || conditionData.get(e)!.shadow) throw e;
    const loc = (compiling as ReadPair | null)?.location();
    site = at; siteProc = loc?.file || by !== globals.get('eval')!.value ? null : by;
    throw loc?.file ? new SchemeError(e.kind, `${e.message} at ${loc.file}:${loc.line}:${loc.col}`, e.irritants) : e;
  } finally { compiling = outer; }
}
function evalForm(form: SchemeValue): SchemeValue {
  if (GEN || tracedNames.size) return driveSync(evalFormG(form));
  const s = sp;
  try { const c = compiled(() => comp(form, null, false)); return c(null); } catch (e) { return unwound(e, s); }
}
/* Evaluate FORM in ENV (an Environment): definitions bind in ENV's own frame. */
function evalIn(form: SchemeValue, env?: SchemeValue): SchemeValue {
  if (GEN || tracedNames.size) return driveSync(evalInG(form, env));
  if (env === undefined || env === null || env === GLOBAL_ENV) return evalForm(form);
  if (!(env instanceof Environment)) throw typeErr('environment', env, 'eval');
  const s = sp;
  try { const c = compiled(() => body(new Pair(form, NIL), env.view(), false)); return c(env.frame); } catch (e) { return unwound(e, s); }
}
/* The same as generators, for a thread (generator mode). */
function compileEvalG(form: SchemeValue, env?: Environment) {
  const stepper = activeStepper(), cooperative = !!TS.liveEvaluation || tracedNames.size > 0 || !GEN && TS.canSuspend;
  const instrument = !!stepper && stepper.mode !== 'continue';
  const build = () => compiled(() => env ? bodyG(new Pair(form, NIL), env.view(), false) : compG(form, null, false));
  if (!cooperative) return build();
  const pass: LivePass = { recipe: {}, replay: false, cooperative, instrument };
  const run = withLivePass(pass, build);
  if (instrument || !pass.sawBreak || TS.unwinding) return run;
  return withLivePass({ recipe: pass.recipe, replay: true, cooperative, instrument: true }, build);
}
function* evalFormG(form: SchemeValue): SchemeGen {
  const s = sp;
  try { checkInterrupt(); const c = compileEvalG(form); return c.d ? c(null) : yield* c(null); } catch (e) { yield* unwoundG(e, s); }
}
function* evalInG(form: SchemeValue, env?: SchemeValue): SchemeGen {
  if (env === undefined || env === null || env === GLOBAL_ENV) return yield* evalFormG(form);
  if (!(env instanceof Environment)) throw typeErr('environment', env, 'eval');
  const s = sp;
  try { checkInterrupt(); const c = compileEvalG(form, env); return c.d ? c(env.frame) : yield* c(env.frame); } catch (e) { yield* unwoundG(e, s); }
}
function* loadFileG(path: string, env?: SchemeValue): SchemeGen {
  for (const f of readAll(readFileText(path), path)) yield* evalInG(f, env);
  return true;
}
/* Switching modes recompiles the prelude. Direct closures can still run under an explicitly
   cooperative command or live evaluation using lazy generator bodies from their original forms. */
function setMode(mode: string) {
  if (mode !== 'gen' && mode !== 'direct') throw new Error('Scheme.setMode: unknown mode ' + mode);
  const was = GEN;
  GEN = mode === 'gen'; TICK_MASK = GEN ? 0xFFF : 0x3FFFF;
  if (was !== GEN) evalString(PRELUDE);
}
/* Compile FORM in SCOPE only to see what it uses: { scopes, refs: [[id, lookup result or null]],
   macros: [[keyword, lookup result or null]] }. The scopes are the ones FORM binds itself. */
function scanClosure(form: SchemeValue, scope: Scope | null) {
  const prev = scan, out: SchScan = { scopes: new Set(), refs: [], macros: [] };
  scan = out;
  try { comp(form, scope, false); } finally { scan = prev; }
  return out;
}
function evalString(src: string, file?: string | null) { let v: SchemeValue = UNSPEC; for (const f of readAll(src, file)) v = evalForm(f); return v; }
function readFileText(path: string) {
  if (!hooks.readFile) throw new SchemeError('file-error', 'Cannot read ' + path + ': no file reader is installed', [path]);
  const t = hooks.readFile(path);
  if (t === null || t === undefined || t === false) throw new SchemeError('file-error', 'Cannot open file: ' + path, [path]);
  return String(t);
}
/* Read PATH through hooks.readFile and evaluate its forms in ENV; the forms carry PATH. */
function loadFile(path: string, env?: SchemeValue) {
  for (const f of readAll(readFileText(path), path)) evalIn(f, env);
  return true;
}

/* ---------- builtins ---------- */
interface SchDefOpts { args?: string; doc?: string; interactive?: SchemeProcedure['interactive'] }
interface SchV8ErrorConstructor extends ErrorConstructor { captureStackTrace(o: object, f?: Function): void }
function def<F extends SchemeProcedure>(name: string, fn: F, opts?: SchDefOpts): F {
  fn.procName = name;
  debugNames.set(fn, name);
  aproposProcedures.add(fn);
  if (opts) { if (opts.doc) fn.doc = opts.doc; if (opts.args) fn.params = opts.args; if (opts.interactive !== undefined) fn.interactive = opts.interactive; }
  /* The server image records each primitive's definer (file:line) for the registry (R4.48); frames skip the
     stack capture. The caller of def (D, CMD, pred, a loop) is the first frame after def itself. */
  if (primitiveSources && fn.defAt === undefined) { try { const o: { stack?: string } = {}; (Error as SchV8ErrorConstructor).captureStackTrace(o, def); fn.defAt = o.stack; } catch (e) { fn.defAt = null; } }
  gdef(name, fn); return fn;
}
const D = <F extends SchemeProcedure>(name: string, args: string, doc: string, fn: F) => def(name, fn, { args, doc });
/* NUM gives a double (a BigInt converts); INT an integer double (a BigInt is out of range there). */
const num = (x: SchemeValue, who?: string): number => { if (typeof x === 'number') return x; if (typeof x === 'bigint') return Number(x); throw typeErr('number', x, who); };
const int = (x: SchemeValue, who?: string): number => { if (Number.isInteger(x)) return x as number; if (typeof x === 'bigint') throw new SchemeError('range-error', `${who ? who + ': ' : ''}${x} is out of range`, [x]); throw typeErr('integer', x, who); };
const str = (x: SchemeValue, who?: string) => { if (typeof x !== 'string') throw typeErr('string', x, who); return x; };
const sym = (x: SchemeValue, who?: string) => { if (!isId(x)) throw typeErr('symbol', x, who); return baseName(x); };
const chr = (x: SchemeValue, who?: string) => { if (!(x instanceof Char)) throw typeErr('char', x, who); return x; };
const vec = (x: SchemeValue, who?: string) => { if (!Array.isArray(x)) throw typeErr('vector', x, who); return x; };
const proc = (x: SchemeValue, who?: string) => { if (typeof x !== 'function' && !(x instanceof Param)) throw typeErr('procedure', x, who); return x as SchemeProcedure | Param; };
const ht = (x: SchemeValue, who?: string) => { if (!(x instanceof Map)) throw typeErr('hash table', x, who); return x; };
const opt = <T>(x: SchemeValue, d: T) => x === undefined ? d : x;

/* numbers: doubles, with BigInt for exact integers beyond ±2^53 (see norm) */
const BMAX = 9007199254740991n, BMIN = -9007199254740991n;
const isExactInt = (x: SchemeValue) => typeof x === 'bigint' || Number.isSafeInteger(x);
/* A BigInt result back in the safe range becomes a double, so 5 and 5n never meet. */
const norm = (b: SchemeNumber) => b <= BMAX && b >= BMIN ? Number(b) : b;
const big = (x: SchemeValue) => typeof x === 'bigint' ? x : BigInt(x as number);
const numx = (x: SchemeValue, who?: string) => { if (typeof x === 'number' || typeof x === 'bigint') return x; throw typeErr('number', x, who); };
const intx = (x: SchemeValue, who?: string) => { if (typeof x === 'bigint' || Number.isInteger(x)) return x as SchemeNumber; throw typeErr('integer', x, who); };
const divz = () => new SchemeError('divide-by-zero', 'Division by zero');
function add(a: SchemeValue, b: SchemeValue, who?: string): SchemeNumber {
  if (typeof a === 'number' && typeof b === 'number') { const r = a + b; if (r <= MAXS && r >= -MAXS) return r; return Number.isSafeInteger(a) && Number.isSafeInteger(b) ? norm(BigInt(a) + BigInt(b)) : r; }
  numx(a, who); numx(b, who);
  return isExactInt(a) && isExactInt(b) ? norm(big(a) + big(b)) : Number(a) + Number(b);
}
function sub(a: SchemeValue, b: SchemeValue, who?: string): SchemeNumber {
  if (typeof a === 'number' && typeof b === 'number') { const r = a - b; if (r <= MAXS && r >= -MAXS) return r; return Number.isSafeInteger(a) && Number.isSafeInteger(b) ? norm(BigInt(a) - BigInt(b)) : r; }
  numx(a, who); numx(b, who);
  return isExactInt(a) && isExactInt(b) ? norm(big(a) - big(b)) : Number(a) - Number(b);
}
function mul(a: SchemeValue, b: SchemeValue, who?: string): SchemeNumber {
  if (typeof a === 'number' && typeof b === 'number') { const r = a * b; if (r <= MAXS && r >= -MAXS) return r; return Number.isSafeInteger(a) && Number.isSafeInteger(b) ? norm(BigInt(a) * BigInt(b)) : r; }
  numx(a, who); numx(b, who);
  return isExactInt(a) && isExactInt(b) ? norm(big(a) * big(b)) : Number(a) * Number(b);
}
function div(a: SchemeValue, b: SchemeValue): SchemeNumber {
  if (typeof a === 'number' && typeof b === 'number') { if (b === 0) throw divz(); return a / b; }
  numx(a, '/'); numx(b, '/');
  if (b === 0) throw divz();
  if (isExactInt(a) && isExactInt(b)) { const A = big(a), B = big(b); if (A % B === 0n) return norm(A / B); }
  return Number(a) / Number(b);
}
const neg = (x: SchemeValue) => typeof x === 'number' ? -x : norm(-numx(x, '-'));
function quotient(a: SchemeValue, b: SchemeValue, who?: string): SchemeNumber {
  if (typeof a === 'number' && typeof b === 'number' && Number.isSafeInteger(a) && Number.isSafeInteger(b)) { if (b === 0) throw divz(); return ((a - a % b) / b) || 0; }
  intx(a, who); intx(b, who);
  if (isExactInt(a) && isExactInt(b)) { const B = big(b); if (B === 0n) throw divz(); return norm(big(a) / B); }
  const y = Number(b); if (y === 0) throw divz(); return Math.trunc(Number(a) / y);
}
function remainder(a: SchemeValue, b: SchemeValue, who?: string): SchemeNumber {
  if (typeof a === 'number' && typeof b === 'number' && Number.isInteger(a) && Number.isInteger(b)) { if (b === 0) throw divz(); return (a % b) || 0; }
  intx(a, who); intx(b, who);
  if (isExactInt(a) && isExactInt(b)) { const B = big(b); if (B === 0n) throw divz(); return norm(big(a) % B); }
  const y = Number(b); if (y === 0) throw divz(); return Number(a) % y;
}
function modulo(a: SchemeValue, b: SchemeValue, who?: string): SchemeNumber {
  if (typeof a === 'number' && typeof b === 'number' && Number.isInteger(a) && Number.isInteger(b)) { if (b === 0) throw divz(); const r = a % b; return r !== 0 && (r < 0) !== (b < 0) ? r + b : r || 0; }
  intx(a, who); intx(b, who);
  if (isExactInt(a) && isExactInt(b)) { const B = big(b); if (B === 0n) throw divz(); const r = big(a) % B; return norm(r !== 0n && (r < 0n) !== (B < 0n) ? r + B : r); }
  const x = Number(a), y = Number(b); if (y === 0) throw divz(); const r = x % y; return r !== 0 && (r < 0) !== (y < 0) ? r + y : r;
}
function gcd2(a: SchemeNumber, b: SchemeNumber): SchemeNumber {
  if (typeof a === 'number' && typeof b === 'number') { a = Math.abs(a); b = Math.abs(b); while (b) [a, b] = [b, a % b]; return a; }
  let A = big(a), B = big(b); if (A < 0n) A = -A; if (B < 0n) B = -B;
  while (B) [A, B] = [B, A % B];
  return norm(A);
}
const absx = (x: SchemeNumber) => typeof x === 'number' ? Math.abs(x) : x < 0n ? -x : x;
function expt(b: SchemeValue, e: SchemeValue): SchemeNumber {
  numx(b, 'expt'); numx(e, 'expt');
  if (isExactInt(b) && isExactInt(e) && (e as SchemeNumber) >= 0) {
    if (typeof b === 'number' && typeof e === 'number' && Math.abs(Math.pow(b, e)) < 2 ** 52) {
      let r = 1, x = b, k = e;
      while (k > 0) { if (k % 2 === 1) r *= x; k = Math.floor(k / 2); if (k) x *= x; }
      return r;
    }
    if (b === 0 || b === 1) return b as SchemeNumber;
    if (b === -1) return big(e) % 2n === 0n ? 1 : -1;
    const bits = Number(e) * Math.log2(Math.abs(Number(b)));
    if (!(bits < 2 ** 24)) throw new SchemeError('range-error', 'expt: the result would be too large', [b, e]);
    return norm(big(b) ** big(e));
  }
  return Math.pow(Number(b), Number(e));
}
function exactOf(x: SchemeValue): SchemeNumber {
  if (typeof x === 'bigint') return x;
  numx(x, 'exact');
  if (Number.isInteger(x)) return Number.isSafeInteger(x) ? x as number : BigInt(x as number);
  return x as number;   // no rationals: a non-integer stays as it is
}
const inexact = (x: SchemeValue) => typeof x === 'bigint' ? Number(x) : numx(x, 'inexact') as number;
const isNumber = (x: SchemeValue): x is SchemeNumber => typeof x === 'number' || typeof x === 'bigint';
const RADIX: { [prefix: string]: number } = { b: 2, o: 8, d: 10, x: 16 };
function parseNumber(t: string, radix = 10): SchemeNumber | false {
  if (t[0] === '#') {
    // One radix and one exactness prefix, in either order.
    const m = /^#(?:([bodx])(?:#([ei]))?|([ei])(?:#([bodx]))?)([^#]+)$/i.exec(t);
    if (!m) return false;
    const r = m[1] || m[4], e = m[2] || m[3];
    const n = parseNumber(m[5], r ? RADIX[r.toLowerCase()] : radix);
    return n === false || !e ? n : /e/i.test(e) ? exactOf(n) : inexact(n);
  }
  if (radix === 10 && !/^[-+.\d]/.test(t)) return false;
  const n = parseInteger(t, radix);
  if (n !== false) return n;
  const ratio = /^([^/]+)\/([^/+-]+)$/.exec(t);
  if (ratio) {
    const p = parseInteger(ratio[1], radix), q = parseInteger(ratio[2], radix);
    return p !== false && !!q && div(p, q);
  }
  if (/^[+-]inf\.0$/i.test(t)) return t[0] === '-' ? -Infinity : Infinity;
  if (/^[+-]nan\.0$/i.test(t)) return NaN;
  return radix === 10 && /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(t) && Number(t);
}
function parseInteger(t: string, radix: number): SchemeNumber | false {
  if (radix === 10) {
    if (!/^[+-]?\d+$/.test(t)) return false;
    const n = Number(t); return n <= MAXS && n >= -MAXS ? n : BigInt(t);
  }
  const m = /^([+-]?)([0-9a-z]+)$/i.exec(t);
  if (!m) return false;
  let b = 0n; const R = BigInt(radix);
  for (const ch of m[2]) { const d = parseInt(ch, 36); if (d >= radix) return false; b = b * R + BigInt(d); }
  return norm(m[1] === '-' ? -b : b);
}
const roundEven = (x: number) => { const r = Math.round(x); return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r; };
D('+', '. numbers', 'Sum of the numbers.', a => { if (a.length === 2) return add(a[0], a[1], '+'); let s: SchemeNumber = 0; for (let i = 0; i < a.length; i++) s = add(s, a[i], '+'); return s; });
D('*', '. numbers', 'Product of the numbers.', a => { if (a.length === 2) return mul(a[0], a[1], '*'); let s: SchemeNumber = 1; for (let i = 0; i < a.length; i++) s = mul(s, a[i], '*'); return s; });
D('-', 'n . numbers', 'Negation of one number, or the first minus the rest.', a => { if (a.length === 2) return sub(a[0], a[1], '-'); if (!a.length) throw err('-: expected at least 1 argument'); if (a.length === 1) return neg(a[0]); let s = numx(a[0], '-'); for (let i = 1; i < a.length; i++) s = sub(s, a[i], '-'); return s; });
D('/', 'n . numbers', 'Reciprocal of one number, or the first divided by the rest.', a => { if (!a.length) throw err('/: expected at least 1 argument'); if (a.length === 1) return div(1, a[0]); let s = a[0]; for (let i = 1; i < a.length; i++) s = div(s, a[i]); return s; });
D('quotient', 'a b', 'Integer quotient, truncating toward zero.', ([a, b]) => quotient(a, b, 'quotient'));
D('remainder', 'a b', 'Remainder with the sign of A.', ([a, b]) => remainder(a, b, 'remainder'));
D('modulo', 'a b', 'Modulo with the sign of B.', ([a, b]) => modulo(a, b, 'modulo'));
D('truncate-quotient', 'a b', 'Integer quotient, truncating toward zero.', ([a, b]) => quotient(a, b, 'truncate-quotient'));
D('truncate-remainder', 'a b', 'Remainder with the sign of A.', ([a, b]) => remainder(a, b, 'truncate-remainder'));
D('floor-remainder', 'a b', 'Modulo with the sign of B.', ([a, b]) => modulo(a, b, 'floor-remainder'));
D('floor-quotient', 'a b', 'Integer quotient, rounding toward minus infinity.', ([a, b]) => quotient(sub(a, modulo(a, b, 'floor-quotient'), 'floor-quotient'), b, 'floor-quotient'));
D('floor/', 'a b', 'Two values: floor quotient and remainder.', ([a, b]) => {
  const r = modulo(a, b, 'floor/');
  return new Values([quotient(sub(a, r), b, 'floor/'), r]);
});
D('truncate/', 'a b', 'Two values: truncating quotient and remainder.', ([a, b]) => new Values([quotient(a, b, 'truncate/'), remainder(a, b, 'truncate/')]));
/* Every finite non-integer double is an odd integer divided by a power of two. */
for (const part of ['numerator', 'denominator']) D(part, 'q', `The ${part} of Q in lowest terms.`, ([q]) => {
  let n = numx(q, part);
  if (typeof n === 'bigint' || Number.isInteger(n)) return part === 'numerator' ? n : 1;
  if (!Number.isFinite(n)) throw typeErr('rational', q, part);
  let shift = 0;
  while (!Number.isInteger(n)) { n *= 2; shift++; }
  return part === 'numerator' ? n : shift < 1024 ? 2 ** shift : 1n << BigInt(shift);
});
D('abs', 'x', 'Absolute value.', ([x]) => absx(numx(x, 'abs')));
D('magnitude', 'x', 'Absolute value.', ([x]) => absx(numx(x, 'magnitude')));
function minmax(a: SchemeValue[], who: string, isMax: boolean) {
  if (!a.length) throw err(who + ': expected at least 1 argument');
  let m = numx(a[0], who), inexactSeen = typeof m === 'number' && !Number.isSafeInteger(m);
  for (let i = 1; i < a.length; i++) {
    const v = numx(a[i], who);
    if (typeof v === 'number' && !Number.isSafeInteger(v)) inexactSeen = true;
    if (v !== v) return NaN;
    if (isMax ? v > m : v < m) m = v;
  }
  return inexactSeen && typeof m === 'bigint' ? Number(m) : m;
}
D('min', 'x . xs', 'Smallest argument.', a => minmax(a, 'min', false));
D('max', 'x . xs', 'Largest argument.', a => minmax(a, 'max', true));
D('gcd', '. ns', 'Greatest common divisor.', a => a.reduce<SchemeNumber>((g, v) => gcd2(g, intx(v, 'gcd')), 0));
D('lcm', '. ns', 'Least common multiple.', a => a.reduce<SchemeNumber>((l, v) => { intx(v, 'lcm'); if (l === 0 || v === 0) return 0; return absx(mul(quotient(l, gcd2(l, v as SchemeNumber), 'lcm'), v, 'lcm')); }, 1));
for (const [n, f] of [['floor', Math.floor], ['ceiling', Math.ceil], ['round', roundEven], ['truncate', Math.trunc]] as [string, (x: number) => number][])
  D(n, 'x', `${n[0].toUpperCase() + n.slice(1)} of X.`, ([x]) => typeof x === 'bigint' ? x : f(numx(x, n) as number));
for (const [n, f] of [['sqrt', Math.sqrt], ['exp', Math.exp], ['sin', Math.sin], ['cos', Math.cos], ['tan', Math.tan], ['asin', Math.asin], ['acos', Math.acos]] as [string, (x: number) => number][])
  D(n, 'x', `${n[0].toUpperCase() + n.slice(1)} of X.`, ([x]) => f(num(x, n)));
D('exact-integer-sqrt', 'n', 'Two values: the integer square root S of N and N - S^2.', ([n]) => {
  intx(n, 'exact-integer-sqrt'); if ((n as SchemeNumber) < 0) throw typeErr('non-negative integer', n, 'exact-integer-sqrt');
  // Newton's steps from a power of two at or above the root come down to it.
  const N = big(n);
  let s = 1n << BigInt(N.toString(16).length * 2);
  for (let next: bigint; s && (next = (s + N / s) / 2n) < s;) s = next;
  return new Values([norm(s), norm(N - s * s)]);
});
D('log', 'x [base]', 'Natural logarithm, or the logarithm in BASE.', ([x, b]) => b === undefined ? Math.log(num(x, 'log')) : Math.log(num(x, 'log')) / Math.log(num(b, 'log')));
D('atan', 'y [x]', 'Arc tangent.', ([y, x]) => x === undefined ? Math.atan(num(y, 'atan')) : Math.atan2(num(y, 'atan'), num(x, 'atan')));
D('expt', 'x y', 'X raised to the power Y (exact for exact integers).', ([x, y]) => expt(x, y));
D('fl/', 'x y', 'Double-precision division, including infinities and NaN on zero divisors.', ([x, y]) => num(x, 'fl/') / num(y, 'fl/'));
D('flexpt', 'x y', 'Double-precision exponentiation without promoting integer results.', ([x, y]) => Math.pow(num(x, 'flexpt'), num(y, 'flexpt')));
D('fllog2', 'x', 'Double-precision base-2 logarithm.', ([x]) => Math.log2(num(x, 'fllog2')));
D('fllog10', 'x', 'Double-precision base-10 logarithm.', ([x]) => Math.log10(num(x, 'fllog10')));
D('exact->inexact', 'x', 'X as a float.', ([x]) => inexact(x));
D('inexact->exact', 'x', 'X as an exact integer when it is an integer.', ([x]) => exactOf(x));
D('exact', 'x', 'X as an exact integer when it is an integer.', ([x]) => exactOf(x));
D('inexact', 'x', 'X as a float.', ([x]) => inexact(x));
D('number->string', 'n [radix]', 'Printed form of N.', ([n, r]) => r === undefined || r === 10 ? write(numx(n, 'number->string')) : numx(n, 'number->string').toString(int(r, 'number->string')));
D('string->number', 's [radix]', 'The number S names, or #f.', ([s, r]) => { return parseNumber(str(s, 'string->number').trim(), r === undefined ? 10 : int(r, 'string->number') as number); });
D('random', '[n]', 'Random integer below N, or a float in [0,1).', ([n]) => {
  if (n === undefined) return Math.random();
  if (typeof n === 'bigint') { let b = 0n; const words = n.toString(16).length / 8 + 2; for (let i = 0; i < words; i++) b = (b << 32n) | BigInt(Math.floor(Math.random() * 2 ** 32)); return norm(b % n); }
  return Number.isInteger(n) ? Math.floor(Math.random() * (n as number)) : Math.random() * num(n, 'random');
});
D('1+', 'n', 'N plus one.', ([n]) => add(n, 1, '1+'));
D('1-', 'n', 'N minus one.', ([n]) => sub(n, 1, '1-'));
D('-1+', 'n', 'N minus one.', ([n]) => sub(n, 1, '-1+'));
D('square', 'n', 'N squared.', ([n]) => mul(n, n, 'square'));
D('exact-integer?', 'x', '#t if X is an exact integer.', ([x]) => isExactInt(x));
D('exact-rational?', 'x', '#t if X is an exact integer (there are no other exact rationals).', ([x]) => isExactInt(x));
const I32 = (x: SchemeValue) => typeof x === 'number' && (x | 0) === x;
function bitop(name: string, a: SchemeValue[], init: number, f32: (x: number, y: number) => number, fbig: (x: bigint, y: bigint) => bigint) {
  let small = true;
  for (const v of a) { intx(v, name); if (!I32(v)) small = false; }
  if (small) { let s = init; for (const v of a) s = f32(s, v as number); return s; }
  for (const v of a) if (!isExactInt(v)) throw typeErr('exact integer', v, name);
  let s = BigInt(init); for (const v of a) s = fbig(s, BigInt(v as SchemeNumber)); return norm(s);
}
D('bitwise-and', '. ns', 'Bitwise and.', a => bitop('bitwise-and', a, -1, (x, y) => x & y, (x, y) => x & y));
D('bitwise-or', '. ns', 'Bitwise or.', a => bitop('bitwise-or', a, 0, (x, y) => x | y, (x, y) => x | y));
D('bitwise-xor', '. ns', 'Bitwise xor.', a => bitop('bitwise-xor', a, 0, (x, y) => x ^ y, (x, y) => x ^ y));
D('bitwise-not', 'n', 'Bitwise complement: -N - 1.', ([n]) => sub(neg(intx(n, 'bitwise-not')), 1, 'bitwise-not'));
function ashift(n: SchemeValue, c: SchemeValue, who: string) {
  intx(n, who); int(c, who);
  if (typeof n === 'number' && Number.isSafeInteger(n)) {
    if ((c as number) < 0) return Math.floor(n / 2 ** -(c as number));
    const r = n * 2 ** (c as number); if (r <= MAXS && r >= -MAXS) return r;
  }
  if (!isExactInt(n)) throw typeErr('exact integer', n, who);
  if ((c as number) > 2 ** 24) throw new SchemeError('range-error', who + ': shift count too large', [c]);
  return norm((c as number) >= 0 ? big(n) << BigInt(c as number) : big(n) >> BigInt(-(c as number)));
}
D('arithmetic-shift', 'n count', 'Shift N left by COUNT bits (right if negative).', ([n, c]) => ashift(n, c, 'arithmetic-shift'));
D('shift-left', 'n count', 'Shift N left by COUNT bits.', ([n, c]) => ashift(n, c, 'shift-left'));
D('shift-right', 'n count', 'Shift N right by COUNT bits.', ([n, c]) => ashift(n, -int(c, 'shift-right'), 'shift-right'));
D('bit-count', 'n', 'Number of 1 bits in N (in its complement if negative).', ([n]) => { let b = big(intx(n, 'bit-count')); if (b < 0n) b = -b - 1n; let k = 0; for (const ch of b.toString(2)) if (ch === '1') k++; return k; });
D('integer-length', 'n', 'Bits needed to represent N.', ([n]) => { let b = big(intx(n, 'integer-length')); if (b < 0n) b = -b - 1n; return b === 0n ? 0 : b.toString(2).length; });
/* = across a double and a BigInt compares values (only a big double can equal a BigInt). */
const numEq = (x: SchemeNumber, y: SchemeNumber) => x === y || (typeof x !== typeof y && x == y);   // eslint-disable-line eqeqeq
function cmp(name: string, f: (x: SchemeNumber, y: SchemeNumber) => boolean) {
  D(name, 'a b . rest', 'Numeric comparison over all arguments.', a => {
    if (a.length === 2) { const x = a[0], y = a[1]; if (typeof x === 'number' && typeof y === 'number') return f(x, y); return f(numx(x, name), numx(y, name)); }
    for (let i = 0; i < a.length; i++) numx(a[i], name);
    for (let i = 0; i + 1 < a.length; i++) if (!f(a[i] as SchemeNumber, a[i + 1] as SchemeNumber)) return false;
    return true;
  });
}
cmp('=', numEq); cmp('<', (x, y) => x < y); cmp('>', (x, y) => x > y); cmp('<=', (x, y) => x <= y); cmp('>=', (x, y) => x >= y);
const pred = (n: string, f: (x: SchemeValue) => SchemeValue, doc?: string) => D(n, 'x', doc || 'Type predicate.', ([x]) => f(x));
pred('number?', isNumber); pred('integer?', x => typeof x === 'bigint' || Number.isInteger(x)); pred('real?', isNumber); pred('complex?', isNumber);
pred('rational?', x => typeof x === 'bigint' || Number.isFinite(x)); pred('exact?', x => isExactInt(x)); pred('inexact?', x => typeof x === 'number' && !Number.isSafeInteger(x));
pred('zero?', x => numx(x, 'zero?') == 0); pred('positive?', x => numx(x, 'positive?') > 0); pred('negative?', x => numx(x, 'negative?') < 0);   // eslint-disable-line eqeqeq
pred('even?', x => typeof x === 'bigint' ? x % 2n === 0n : int(x, 'even?') % 2 === 0); pred('odd?', x => typeof x === 'bigint' ? x % 2n !== 0n : int(x, 'odd?') % 2 !== 0);
pred('nan?', x => Number.isNaN(x)); pred('infinite?', x => x === Infinity || x === -Infinity); pred('finite?', x => typeof x === 'bigint' || Number.isFinite(x));

/* booleans and equivalence */
D('not', 'x', '#t if X is #f.', ([x]) => x === false);
pred('boolean?', x => typeof x === 'boolean');
D('eq?', 'a b', '#t if A and B are the same object.', ([a, b]) => a === b || (a instanceof Char && b instanceof Char && a.code === b.code));
D('eqv?', 'a b', '#t if A and B are the same object or equal numbers/chars.', ([a, b]) => eqv(a, b));
D('equal?', 'a b', '#t if A and B have the same structure.', ([a, b]) => equal(a, b));
function sameArgs(a: SchemeValue[]) { for (let i = 1; i < a.length; i++) if (a[i] !== a[0]) return false; return true; }
D('boolean=?', 'a b . rest', '#t if all booleans are equal.', a => sameArgs(a));

/* pairs and lists */
pred('pair?', x => x instanceof Pair); pred('null?', x => x === NIL); pred('list?', x => isList(x));
D('cons', 'a b', 'A new pair.', ([a, b]) => new Pair(a, b));
D('car', 'p', 'First element of a pair.', ([p]) => car(p));
D('cdr', 'p', 'Rest of a pair.', ([p]) => cdr(p));
for (const path of ['aa', 'ad', 'da', 'dd', 'aaa', 'aad', 'ada', 'add', 'daa', 'dad', 'dda', 'ddd',
  'aaaa', 'aaad', 'aada', 'aadd', 'adaa', 'adad', 'adda', 'addd', 'daaa', 'daad', 'dada', 'dadd', 'ddaa', 'ddad', 'ddda', 'dddd'])
  D('c' + path + 'r', 'p', `Composition of car/cdr: c${path}r.`, ([p]) => { let v = p; for (let i = path.length - 1; i >= 0; i--) v = path[i] === 'a' ? car(v) : cdr(v); return v; });
D('set-car!', 'p v', 'Set the car of P.', ([p, v]) => { if (!(p instanceof Pair)) throw typeErr('pair', p, 'set-car!'); p.car = v; return UNSPEC; });
D('set-cdr!', 'p v', 'Set the cdr of P.', ([p, v]) => { if (!(p instanceof Pair)) throw typeErr('pair', p, 'set-cdr!'); p.cdr = v; return UNSPEC; });
D('list', '. xs', 'A list of the arguments.', a => listOf(a));
D('cons*', 'x . xs', 'Like list, but the last argument is the tail.', a => listOf(a.slice(0, -1), a[a.length - 1]));
D('make-list', 'n [fill]', 'A list of N copies of FILL.', ([n, f]) => listOf(new Array(int(n, 'make-list')).fill(opt(f, UNSPEC))));
D('length', 'list', 'Number of elements.', ([l]) => arr(l).length);
D('append', '. lists', 'The lists joined; the last is shared.', a => { if (!a.length) return NIL; let r = a[a.length - 1]; for (let i = a.length - 2; i >= 0; i--) r = listOf(arr(a[i]), r); return r; });
D('append!', '. lists', 'Like append.', a => (gref('append') as SchemeProcedure)(a));
D('reverse', 'list', 'The list reversed.', ([l]) => listOf(arr(l).reverse()));
D('reverse!', 'list', 'The list reversed.', ([l]) => listOf(arr(l).reverse()));
function seqIndex(x: SchemeValue, lo: number, hi: number, who: string) {
  const i = int(x, who);
  if (i < lo || i > hi) throw new SchemeError('range-error', `${who}: index ${i} outside ${lo}..${hi}`, [x]);
  return i;
}
function listTail(l: SchemeValue, k: SchemeValue, who: string) {
  for (let i = seqIndex(k, 0, Number.MAX_SAFE_INTEGER, who); i > 0; i--) {
    if (!(l instanceof Pair)) throw new SchemeError('range-error', who + ': index out of range', [k]);
    l = l.cdr;
  }
  return l;
}
function listCell(l: SchemeValue, k: SchemeValue, who: string) {
  const c = listTail(l, k, who);
  if (!(c instanceof Pair)) throw new SchemeError('range-error', who + ': index out of range', [k]);
  return c;
}
D('list-tail', 'list k', 'LIST without its first K elements.', ([l, k]) => listTail(l, k, 'list-tail'));
D('list-head', 'list k', 'The first K elements of LIST.', ([l, k]) => listOf(arr(l).slice(0, int(k, 'list-head'))));
D('list-ref', 'list k', 'Element K of LIST.', ([l, k]) => listCell(l, k, 'list-ref').car);
D('list-index', 'pred list', 'Index of the first element satisfying PRED, or #f.', ([p, l]) => { const i = arr(l).findIndex(x => callProc(p, [x]) !== false); return i < 0 ? false : i; });
D('list-copy', 'obj', 'Copy the pairs along the spine of OBJ, sharing its final tail.', ([x]) => {
  if (!(x instanceof Pair)) return x;
  const first = new Pair(x.car, x.cdr);
  let last = first, slow = x, n = 0;
  while (last.cdr instanceof Pair) {
    const p = last.cdr;
    if (p === slow) throw err('list-copy: circular list');
    last = last.cdr = new Pair(p.car, p.cdr);
    if (++n % 2 === 0) slow = slow.cdr as Pair;
  }
  return first;
});
D('last', 'list', 'The last element.', ([l]) => { const a = arr(l); if (!a.length) throw err('last: empty list'); return a[a.length - 1]; });
D('last-pair', 'list', 'The last pair.', ([l]) => { finite(l); let c = l; while (c instanceof Pair && c.cdr instanceof Pair) c = c.cdr; return c; });
D('first', 'list', 'The first element.', ([l]) => car(l));
D('second', 'list', 'The second element.', ([l]) => car(cdr(l)));
D('third', 'list', 'The third element.', ([l]) => car(cdr(cdr(l))));
D('iota', 'n [start step]', 'List of N numbers from START by STEP.', ([n, s, st]) => { const out: SchemeValue[] = []; for (let i = 0; i < int(n, 'iota'); i++) out.push((opt(s, 0) as number) + i * (opt(st, 1) as number)); return listOf(out); });
D('memq', 'x list', 'Tail of LIST starting at X (eq?).', ([x, l]) => { let c = l, left = LONG_LIST; while (c instanceof Pair) { if (--left === 0) finite(c); if (c.car === x) return c; c = c.cdr; } return false; });
D('memv', 'x list', 'Tail of LIST starting at X (eqv?).', ([x, l]) => { let c = l, left = LONG_LIST; while (c instanceof Pair) { if (--left === 0) finite(c); if (eqv(c.car, x)) return c; c = c.cdr; } return false; });
D('member', 'x list [pred]', 'Tail of LIST starting at an element equal to X.', ([x, l, p]) => { let c = l, left = LONG_LIST; while (c instanceof Pair) { if (--left === 0) finite(c); if (p ? callProc(p, [x, c.car]) !== false : equal(c.car, x)) return c; c = c.cdr; } return false; });
D('assq', 'key alist', 'First pair of ALIST whose car is KEY (eq?).', ([k, l]) => { let c = l, left = LONG_LIST; while (c instanceof Pair) { if (--left === 0) finite(c); if (c.car instanceof Pair && c.car.car === k) return c.car; c = c.cdr; } return false; });
D('assv', 'key alist', 'First pair whose car is KEY (eqv?).', ([k, l]) => { let c = l, left = LONG_LIST; while (c instanceof Pair) { if (--left === 0) finite(c); if (c.car instanceof Pair && eqv(c.car.car, k)) return c.car; c = c.cdr; } return false; });
D('assoc', 'key alist [pred]', 'First pair whose car equals KEY.', ([k, l, p]) => { let c = l, left = LONG_LIST; while (c instanceof Pair) { if (--left === 0) finite(c); if (c.car instanceof Pair && (p ? callProc(p, [k, c.car.car]) !== false : equal(c.car.car, k))) return c.car; c = c.cdr; } return false; });
D('assq-ref', 'alist key [default]', 'Value for KEY in ALIST, or DEFAULT.', ([l, k, d]) => { let c = l, left = LONG_LIST; while (c instanceof Pair) { if (--left === 0) finite(c); if (c.car instanceof Pair && (c.car.car === k || equal(c.car.car, k))) return c.car.cdr; c = c.cdr; } return opt(d, false); });
D('assq-set', 'alist key value', 'ALIST with KEY set to VALUE.', ([l, k, v]) => { const a = arr(l); const i = a.findIndex(p => p instanceof Pair && p.car === k); if (i >= 0) { a[i] = new Pair(k, v); return listOf(a); } return new Pair(new Pair(k, v), l); });
D('delete', 'x list', 'LIST without elements equal to X.', ([x, l]) => listOf(arr(l).filter(e => !equal(e, x))));
D('delete!', 'x list', 'LIST without elements equal to X.', ([x, l]) => listOf(arr(l).filter(e => !equal(e, x))));
D('delq', 'x list', 'LIST without X (eq?).', ([x, l]) => listOf(arr(l).filter(e => e !== x)));
D('delete-duplicates', 'list [pred]', 'LIST without later duplicates.', ([l, p]) => { const out: SchemeValue[] = []; for (const e of arr(l)) if (!out.some(o => p ? callProc(p, [o, e]) !== false : equal(o, e))) out.push(e); return listOf(out); });
function shortestList(ls: SchemeValue[], who: string) {
  let n = Infinity;
  for (const l of ls) {
    const length = properLength(l);
    if (length < 0) throw typeErr('list', l, who);
    n = Math.min(n, length);
  }
  if (n === Infinity) throw err(who + ': needs at least one finite list');
  return n;
}
function nextListRow(ls: SchemeValue[]) {
  return ls.map((l, i) => { const p = l as Pair; ls[i] = p.cdr; return p.car; });
}
/* The arguments of each call of a procedure over LS, read before the first call. */
function callRows(ls: SchemeValue[], who: string): SchemeValue[][] {
  if (ls.length === 1) return arr(ls[0]).map(x => [x]);
  return Array.from({ length: shortestList(ls, who) }, () => nextListRow(ls));
}
D('map', 'f list . lists', 'Apply F to each element; collect the results.', ([f, ...ls]) => {
  if (ls.length === 1) {
    const out = arr(ls[0]);
    for (let i = 0; i < out.length; i++) out[i] = callProc(f, [out[i]]);
    return listOf(out);
  }
  const n = shortestList(ls, 'map'), out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = callProc(f, nextListRow(ls));
  return listOf(out);
});
D('for-each', 'f list . lists', 'Apply F to each element for effect.', ([f, ...ls]) => {
  if (ls.length === 1) { for (const x of arr(ls[0])) callProc(f, [x]); }
  else { const n = shortestList(ls, 'for-each'); for (let i = 0; i < n; i++) callProc(f, nextListRow(ls)); }
  return UNSPEC;
});
D('append-map', 'f list . lists', 'Append the lists returned by F.', ([f, ...ls]) => { const out: SchemeValue[] = []; for (const row of callRows(ls, 'append-map')) for (const y of arr(callProc(f, row))) out.push(y); return listOf(out); });
D('filter-map', 'f list . lists', 'Results of F that are not #f.', ([f, ...ls]) => listOf(callRows(ls, 'filter-map').map(row => callProc(f, row)).filter(v => v !== false)));
D('filter', 'pred list', 'Elements satisfying PRED.', ([p, l]) => listOf(arr(l).filter(x => callProc(p, [x]) !== false)));
D('remove', 'pred list', 'Elements not satisfying PRED.', ([p, l]) => listOf(arr(l).filter(x => callProc(p, [x]) === false)));
D('partition', 'pred list', 'Two values: elements satisfying PRED and the rest.', ([p, l]) => { const a: SchemeValue[] = [], b: SchemeValue[] = []; for (const x of arr(l)) (callProc(p, [x]) !== false ? a : b).push(x); return new Values([listOf(a), listOf(b)]); });
D('reduce', 'f init list', 'Combine the elements of LIST with F from the left; INIT for an empty list.', ([f, init, l]) => { const a = arr(l); if (!a.length) return init; let acc = a[0]; for (let i = 1; i < a.length; i++) acc = callProc(f, [a[i], acc]); return acc; });
const minLen = (as: SchemeValue[][]) => as.length ? Math.min(...as.map(a => a.length)) : 0;
D('fold', 'f init list . lists', 'Left fold: (f elem acc).', ([f, init, ...ls]) => { const as = ls.map(l => arr(l)); const n = minLen(as); let acc = init; for (let i = 0; i < n; i++) acc = callProc(f, [...as.map(a => a[i]), acc]); return acc; });
D('fold-left', 'f init list . lists', 'Left fold: (f acc elem).', ([f, init, ...ls]) => { const as = ls.map(l => arr(l)), n = minLen(as); let acc = init; for (let i = 0; i < n; i++) acc = callProc(f, [acc, ...as.map(a => a[i])]); return acc; });
D('fold-right', 'f init list . lists', 'Right fold: (f elem acc).', ([f, init, ...ls]) => { const as = ls.map(l => arr(l)); let acc = init; for (let i = minLen(as) - 1; i >= 0; i--) acc = callProc(f, [...as.map(a => a[i]), acc]); return acc; });
D('find', 'pred list', 'First element satisfying PRED, or #f.', ([p, l]) => { for (const x of arr(l)) if (callProc(p, [x]) !== false) return x; return false; });
D('find-tail', 'pred list', 'First tail whose car satisfies PRED, or #f.', ([p, l]) => { let c = l; while (c instanceof Pair) { if (callProc(p, [c.car]) !== false) return c; c = c.cdr; } return false; });
D('any', 'pred list . lists', 'First non-#f result of PRED, or #f.', ([p, ...ls]) => { const as = ls.map(l => arr(l)); const n = minLen(as); for (let i = 0; i < n; i++) { const v = callProc(p, as.map(a => a[i])); if (v !== false) return v; } return false; });
D('every', 'pred list . lists', '#f if any element fails PRED, else the last result.', ([p, ...ls]) => { const as = ls.map(l => arr(l)); const n = minLen(as); let v: SchemeValue = true; for (let i = 0; i < n; i++) { v = callProc(p, as.map(a => a[i])); if (v === false) return false; } return v; });
D('count', 'pred list . lists', 'Number of elements satisfying PRED.', ([p, ...ls]) => callRows(ls, 'count').filter(row => callProc(p, row) !== false).length);
D('take', 'list k', 'The first K elements.', ([l, k]) => listOf(arr(l).slice(0, int(k, 'take'))));
D('drop', 'list k', 'LIST without the first K elements.', ([l, k]) => { let c = l; for (let i = 0; i < int(k, 'drop'); i++) c = cdr(c); return c; });
D('take-while', 'pred list', 'Leading elements satisfying PRED.', ([p, l]) => { const out: SchemeValue[] = []; for (const x of arr(l)) { if (callProc(p, [x]) === false) break; out.push(x); } return listOf(out); });
D('drop-while', 'pred list', 'LIST after the leading elements satisfying PRED.', ([p, l]) => { let c = l; while (c instanceof Pair && callProc(p, [c.car]) !== false) c = c.cdr; return c; });
D('sort', 'seq less', 'SEQ (a list or vector) sorted stably by LESS.', ([l, p]) => { const a = (Array.isArray(l) ? l.slice() : arr(l)).sort((x, y) => callProc(p, [x, y]) !== false ? -1 : callProc(p, [y, x]) !== false ? 1 : 0); return Array.isArray(l) ? a : listOf(a); });
D('sort!', 'seq less', 'Like sort; a vector is sorted in place.', ([l, p]) => {
  const sorted = (gref('sort') as SchemeProcedure)([l, p]) as SchemeValue;
  if (!Array.isArray(l)) return sorted;
  (sorted as SchemeValue[]).forEach((x, i) => { l[i] = x; });
  return l;
});
D('list-set!', 'list k v', 'Set element K of LIST.', ([l, k, v]) => { listCell(l, k, 'list-set!').car = v; return UNSPEC; });
D('apply', 'f . args', 'Call F with the arguments; the last argument is a list of more.', ([f, ...a]) => { const args = a.length ? a.slice(0, -1).concat(arr(a[a.length - 1])) : []; return new TailCall(f, args); });

/* symbols, keywords */
pred('symbol?', x => isId(x) && !isKeyword(baseName(x))); pred('keyword?', x => isKeyword(baseName(x)));
D('symbol=?', 'a b . rest', '#t if all symbols are the same symbol.', a => {
  const first = baseName(a[0]);
  for (let i = 1; i < a.length; i++) if (baseName(a[i]) !== first) return false;
  return true;
});
D('symbol->string', 's', 'Name of S.', ([s]) => sym(s, 'symbol->string').name);
D('string->symbol', 's', 'The symbol named S.', ([s]) => intern(str(s, 'string->symbol')));
D('symbol-append', '. syms', 'Symbol whose name joins the names.', a => intern(a.map(s => sym(s, 'symbol-append').name).join('')));
D('gensym', '[prefix]', 'A fresh uninterned symbol.', ([p]) => gensym(isId(p) ? p.name : typeof p === 'string' ? p : 'g'));
D('keyword->symbol', 'k', 'The symbol with the keyword’s name.', ([k]) => intern(sym(k, 'keyword->symbol').name.replace(/^:/, '')));
D('symbol->keyword', 's', 'The keyword with the symbol’s name.', ([s]) => intern(':' + sym(s, 'symbol->keyword').name));
D('keyword->string', 'k', 'Name of the keyword without the colon.', ([k]) => sym(k, 'keyword->string').name.replace(/^:/, ''));
D('string->keyword', 's', 'The keyword named S.', ([s]) => intern(':' + str(s, 'string->keyword')));
D('symbol<?', 'a b', 'Alphabetic order of symbol names.', ([a, b]) => sym(a).name < sym(b).name);

/* chars */
pred('char?', x => x instanceof Char);
D('char->integer', 'c', 'Code point of C.', ([c]) => chr(c, 'char->integer').code);
D('integer->char', 'n', 'Character with code N.', ([n]) => {
  const code = int(n, 'integer->char');
  if (code < 0 || code > 0x10ffff) throw new SchemeError('range-error', `integer->char: no character has the code ${code}`, [n]);
  return mkchar(code);
});
D('char-upcase', 'c', 'Upper-case C.', ([c]) => mkchar(String.fromCodePoint(chr(c, 'char-upcase').code).toUpperCase().codePointAt(0)!));
D('char-downcase', 'c', 'Lower-case C.', ([c]) => mkchar(String.fromCodePoint(chr(c, 'char-downcase').code).toLowerCase().codePointAt(0)!));
const cs = (c: SchemeValue) => String.fromCodePoint(chr(c).code);
pred('char-alphabetic?', c => /\p{L}/u.test(cs(c))); pred('char-numeric?', c => /\p{N}/u.test(cs(c))); pred('char-whitespace?', c => /\s/u.test(cs(c)));
pred('char-upper-case?', c => /\p{Lu}/u.test(cs(c))); pred('char-lower-case?', c => /\p{Ll}/u.test(cs(c)));
D('char->digit', 'c [radix]', 'Digit value of C, or #f.', ([c, r]) => { const v = parseInt(cs(c), opt(r, 10) as number); return isNaN(v) ? false : v; });
D('digit->char', 'n [radix]', 'Character for digit N, or #f if RADIX has no such digit.', ([n, r]) => {
  const d = int(n, 'digit->char'), radix = opt(r, 10) as number;
  return d >= 0 && d < radix && radix <= 36 ? mkchar(d.toString(36).charCodeAt(0)) : false;
});
D('digit-value', 'c', 'Digit value of C, or #f.', ([c]) => { const v = parseInt(cs(c), 10); return isNaN(v) ? false : v; });
/* Default Unicode folding is per scalar, not locale-sensitive lowercasing of a word.
   Upper then lower unifies variants like final sigma; Unicode keeps dotless i, folds
   Cherokee to uppercase, and fully expands capital sharp s. */
function foldScalar(c: string, simple: boolean): string {
  if (c === '\u0131') return c;
  if ((c >= '\u13a0' && c <= '\u13fd') || (c >= '\uab70' && c <= '\uabbf')) return c.toUpperCase();
  if (c === '\u1e9e') return simple ? 'ß' : 'ss';
  const folded = c.toUpperCase().toLowerCase();
  if (!simple || folded.length === (folded.codePointAt(0)! > 0xffff ? 2 : 1)) return folded;
  // When the full fold expands, the simple mapping is lowercase or identity,
  // except these three mappings from Unicode CaseFolding.txt (status S).
  if (c === '\u1fd3') return '\u0390';
  if (c === '\u1fe3') return '\u03b0';
  if (c === '\ufb05') return '\ufb06';
  const lower = c.toLowerCase();
  return lower.length === 1 ? lower : c;
}
function foldString(s: string) {
  if (/^[\x00-\x7f]*$/.test(s)) return s.toLowerCase();
  let out = '';
  for (const c of s) out += foldScalar(c, false);
  return out;
}
D('char-foldcase', 'c', 'Simple default case fold of C.', ([c]) => mkchar(foldScalar(cs(c), true).codePointAt(0)!));
function comparisons<T extends string | number>(prefix: string, key: (v: SchemeValue, who: string) => T) {
  for (const [op, f] of [['=', (a, b) => a === b], ['<', (a, b) => a < b], ['>', (a, b) => a > b],
    ['<=', (a, b) => a <= b], ['>=', (a, b) => a >= b]] as [string, (a: T, b: T) => boolean][]) {
    const name = prefix + op + '?';
    D(name, 'a b . rest', 'Compare adjacent arguments in order.', a => {
      if (!a.length) return true;
      let prev = key(a[0], name);
      for (let i = 1; i < a.length; i++) { const next = key(a[i], name); if (!f(prev, next)) return false; prev = next; }
      return true;
    });
  }
}
comparisons('char', (c, who) => chr(c, who).code);
comparisons('char-ci', c => foldScalar(cs(c), true).codePointAt(0)!);
D('char->string', 'c', 'One-character string.', ([c]) => cs(c));

/* strings (immutable) */
pred('string?', x => typeof x === 'string');
D('string-length', 's', 'Number of characters.', ([s]) => str(s, 'string-length').length);
D('string-ref', 's k', 'Character K of S.', ([s, k]) => { str(s, 'string-ref'); int(k, 'string-ref'); if ((k as number) < 0 || (k as number) >= (s as string).length) throw new SchemeError('range-error', `string-ref: index ${k} out of range`); return mkchar((s as string).charCodeAt(k as number)); });
const seqStart = (a: SchemeValue, len: number, who: string) => a === undefined ? 0 : seqIndex(a, 0, len, who);
const seqEnd = (b: SchemeValue, start: number, len: number, who: string) => b === undefined ? len : seqIndex(b, start, len, who);
function stringSlice(s: SchemeValue, a: SchemeValue, b: SchemeValue, who: string) {
  const text = str(s, who), start = seqStart(a, text.length, who);
  return text.slice(start, seqEnd(b, start, text.length, who));
}
D('substring', 's start [end]', 'Part of S from START to END.', ([s, a, b]) => stringSlice(s, a, b, 'substring'));
D('string-append', '. strings', 'The strings joined.', a => a.map(s => str(s, 'string-append')).join(''));
D('string', '. chars', 'A string of the characters (strings are spliced in).', a => a.map(c => typeof c === 'string' ? c : cs(c)).join(''));
D('make-string', 'n [char]', 'N copies of CHAR.', ([n, c]) => (c === undefined ? ' ' : cs(c)).repeat(int(n, 'make-string')));
D('string-copy', 's [start end]', 'A copy of part of S.', ([s, a, b]) => stringSlice(s, a, b, 'string-copy'));
D('string->list', 's [start end]', 'The characters of S between START and END.', ([s, a, b]) => {
  const first = new Pair(undefined, NIL); let last = first;
  for (const c of stringSlice(s, a, b, 'string->list')) last = last.cdr = new Pair(mkchar(c.codePointAt(0)!), NIL);
  return first.cdr;
});
D('list->string', 'list', 'A string of the characters in LIST.', ([l]) => arr(l).map(c => cs(c)).join(''));
D('string->vector', 's [start end]', 'The characters between START and END as a vector.', ([s, a, b]) => Array.from(stringSlice(s, a, b, 'string->vector'), c => mkchar(c.codePointAt(0)!)));
D('string-upcase', 's', 'S in upper case.', ([s]) => str(s, 'string-upcase').toUpperCase());
D('string-downcase', 's', 'S in lower case.', ([s]) => str(s, 'string-downcase').toLowerCase());
D('string-titlecase', 's', 'S with each word capitalized.', ([s]) => str(s).toLowerCase().replace(/(^|[^\p{L}\p{N}])(\p{L})/gu, (m, a, b) => a + b.toUpperCase()));
D('string-null?', 's', '#t if S is empty.', ([s]) => str(s, 'string-null?') === '');
D('string-index', 's pred-or-char [start]', 'Index of the first character matching, or #f.', ([s, p, st]) => {
  const text = str(s, 'string-index');
  for (let i = opt(st, 0) as number; i < text.length; i++) {
    const code = text.codePointAt(i)!;
    if (p instanceof Char ? p.code === code : callProc(p, [mkchar(code)]) !== false) return i;
    if (code > 0xffff) i++;
  }
  return false;
});
D('string-rindex', 's pred-or-char', 'Index of the last character matching, or #f.', ([s, p]) => {
  const text = str(s, 'string-rindex');
  for (let i = text.length - 1; i >= 0; i--) {
    if (i > 0 && text.codePointAt(i - 1)! > 0xffff) i--;
    const code = text.codePointAt(i)!;
    if (p instanceof Char ? p.code === code : callProc(p, [mkchar(code)]) !== false) return i;
  }
  return false;
});
D('string-search-forward', 'pattern s start', 'Index of PATTERN in S at or after START, or #f.', ([p, s, st]) => { const i = str(s).indexOf(str(p), opt(st, 0) as number); return i < 0 ? false : i; });
D('string-search-backward', 'pattern s end', 'End index of the last PATTERN in S before END, or #f.', ([p, s, e]) => {
  const from = (opt(e, str(s).length) as number) - str(p).length;
  const i = from < 0 ? -1 : (s as string).lastIndexOf(p as string, from);
  return i < 0 ? false : i + (p as string).length;
});
D('string-search-all', 'pattern s', 'Indices of every PATTERN in S.', ([p, s]) => { const out: SchemeValue[] = []; let i = -1; while (i < str(s).length && (i = (s as string).indexOf(str(p), i + 1)) >= 0) out.push(i); return listOf(out); });
D('string-contains', 's pattern', 'Index of PATTERN in S, or #f.', ([s, p]) => { const i = str(s).indexOf(str(p)); return i < 0 ? false : i; });
D('string-prefix?', 'prefix s', '#t if S starts with PREFIX.', ([p, s]) => str(s, 'string-prefix?').startsWith(str(p)));
D('string-prefix-length', 'a b', 'How many characters A and B begin with alike.', ([a, b]) => {
  const x = str(a, 'string-prefix-length'), y = str(b, 'string-prefix-length'), n = Math.min(x.length, y.length);
  let i = 0;
  while (i < n && x.charCodeAt(i) === y.charCodeAt(i)) i++;
  return i > 0 && (x.charCodeAt(i - 1) & 0xfc00) === 0xd800 ? i - 1 : i; // never half a character
});
D('string-suffix?', 'suffix s', '#t if S ends with SUFFIX.', ([p, s]) => str(s, 'string-suffix?').endsWith(str(p)));
D('string-prefix-ci?', 'prefix s', '#t if S starts with PREFIX, ignoring case.', ([p, s]) => str(s).toLowerCase().startsWith(str(p).toLowerCase()));
D('string-join', 'strings [delimiter]', 'The strings joined by DELIMITER (a char or string; a space by default).', ([l, d]) => arr(l).map(s => str(s, 'string-join')).join(d instanceof Char ? cs(d) : str(opt(d, ' '), 'string-join')));
D('string-split', 's delimiter', 'Split S at every DELIMITER (a char or string).', ([s, d]) => listOf(str(s, 'string-split').split(d instanceof Char ? cs(d) : str(d))));
D('string-trim', 's', 'S without leading and trailing whitespace.', ([s]) => str(s, 'string-trim').trim());
D('string-trim-left', 's', 'S without leading whitespace.', ([s]) => str(s).trimStart());
D('string-trim-right', 's', 'S without trailing whitespace.', ([s]) => str(s).trimEnd());
D('string-pad-left', 's n [char]', 'S padded on the left to N characters.', ([s, n, c]) => { const t = str(s).padStart(int(n), c ? cs(c) : ' '); return t.slice(t.length - (n as number)); });
D('string-pad-right', 's n [char]', 'S padded on the right to N characters.', ([s, n, c]) => str(s).padEnd(int(n), c ? cs(c) : ' ').slice(0, n as number));
D('string-reverse', 's', 'S reversed.', ([s]) => [...str(s)].reverse().join(''));
D('string-replace', 's from to', 'S with every FROM replaced by TO.', ([s, f, t]) => str(s).split(str(f)).join(str(t)));
D('string-count', 's pred-or-char', 'Number of characters matching.', ([s, p]) => [...str(s)].filter(c => p instanceof Char ? c.codePointAt(0) === p.code : callProc(p, [mkchar(c.codePointAt(0)!)]) !== false).length);
/* Iteration consumes whole code points, even though string slice indices are UTF-16 offsets. */
function* stringRows(ss: SchemeValue[], who: string) {
  if (!ss.length) throw err(who + ': needs at least one string');
  for (const s of ss) str(s, who);
  const offsets = new Array<number>(ss.length).fill(0);
  while (true) {
    const args = new Array<Char>(ss.length);
    for (let j = 0; j < ss.length; j++) {
      const code = (ss[j] as string).codePointAt(offsets[j]);
      if (code === undefined) return;
      args[j] = mkchar(code);
      offsets[j] += code > 0xffff ? 2 : 1;
    }
    yield args;
  }
}
/* Edwin also accepts returned strings (e.g. escaping nonprinting characters in notmuch). */
const mappedText = (r: SchemeValue) => r instanceof Char ? cs(r) : str(r, 'string-map');
D('string-for-each', 'f s . strings', 'Apply F to corresponding characters for effect.', ([f, ...ss]) => { for (const row of stringRows(ss, 'string-for-each')) callProc(f, row); return UNSPEC; });
D('string-map', 'f s . strings', 'Join the characters (or strings) returned by F.', ([f, ...ss]) => { let out = ''; for (const row of stringRows(ss, 'string-map')) out += mappedText(callProc(f, row)); return out; });
D('string-foldcase', 's', 'Full default case fold of S.', ([s]) => foldString(str(s, 'string-foldcase')));
comparisons('string', str);
comparisons('string-ci', (s, who) => foldString(str(s, who)));
D('string->utf8-length', 's', 'Bytes in the UTF-8 encoding.', ([s]) => new TextEncoder().encode(str(s)).length);
D('number->padded-string', 'n width', 'N padded with zeros to WIDTH.', ([n, w]) => String(n).padStart(w as number, '0'));

/* vectors */
pred('vector?', x => Array.isArray(x));
D('vector', '. xs', 'A vector of the arguments.', a => allocatedVector([...a]));
D('make-vector', 'n [fill]', 'A vector of N copies of FILL.', ([n, f]) => allocatedVector(new Array<SchemeValue>(int(n, 'make-vector')).fill(opt(f, false))));
D('vector-length', 'v', 'Number of elements.', ([v]) => vec(v, 'vector-length').length);
D('vector-ref', 'v k', 'Element K.', ([v, k]) => { vec(v, 'vector-ref'); int(k, 'vector-ref'); if ((k as number) < 0 || (k as number) >= (v as SchemeValue[]).length) throw new SchemeError('range-error', `vector-ref: index ${k} out of range`); return (v as SchemeValue[])[k as number]; });
D('vector-set!', 'v k x', 'Set element K.', ([v, k, x]) => { vec(v, 'vector-set!'); int(k, 'vector-set!'); if ((k as number) < 0 || (k as number) >= (v as SchemeValue[]).length) throw new SchemeError('range-error', `vector-set!: index ${k} out of range`); (v as SchemeValue[])[k as number] = x; return UNSPEC; });
D('vector->list', 'v [start end]', 'The elements between START and END as a list.', ([v, a, b]) => {
  const xs = vec(v, 'vector->list'), start = seqStart(a, xs.length, 'vector->list'), end = seqEnd(b, start, xs.length, 'vector->list');
  let out: SchemeValue = NIL; for (let i = end - 1; i >= start; i--) out = new Pair(xs[i], out);
  return out;
});
D('vector->string', 'v [start end]', 'The characters between START and END as a string.', ([v, a, b]) => {
  const xs = vec(v, 'vector->string'), start = seqStart(a, xs.length, 'vector->string'), end = seqEnd(b, start, xs.length, 'vector->string');
  let out = ''; for (let i = start; i < end; i++) out += cs(xs[i]);
  return out;
});
D('list->vector', 'list', 'The elements as a vector.', ([l]) => allocatedVector(arr(l)));
function shortestVector(vs: SchemeValue[], who: string) {
  if (!vs.length) throw err(who + ': needs at least one vector');
  let n = Infinity; for (const v of vs) n = Math.min(n, vec(v, who).length);
  return n;
}
const vectorRow = (vs: SchemeValue[], i: number) => vs.map(v => (v as SchemeValue[])[i]);
D('vector-map', 'f v . vectors', 'Vector of F applied to corresponding elements.', ([f, ...vs]) => { const n = shortestVector(vs, 'vector-map'), out = new Array(n); for (let i = 0; i < n; i++) out[i] = callProc(f, vectorRow(vs, i)); return allocatedVector(out); });
D('vector-for-each', 'f v . vectors', 'Apply F to corresponding elements for effect.', ([f, ...vs]) => { const n = shortestVector(vs, 'vector-for-each'); for (let i = 0; i < n; i++) callProc(f, vectorRow(vs, i)); return UNSPEC; });
D('vector-fill!', 'v x [start end]', 'Set elements between START and END to X.', ([v, x, a, b]) => {
  const xs = vec(v, 'vector-fill!'), start = seqStart(a, xs.length, 'vector-fill!');
  xs.fill(x, start, seqEnd(b, start, xs.length, 'vector-fill!')); return UNSPEC;
});
D('vector-copy', 'v [start end]', 'A copy of part of V.', ([v, a, b]) => {
  const xs = vec(v, 'vector-copy'), start = seqStart(a, xs.length, 'vector-copy');
  return xs.slice(start, seqEnd(b, start, xs.length, 'vector-copy'));
});
D('vector-copy!', 'to at from [start end]', 'Copy elements of FROM into TO, starting at AT; overlap is allowed.', ([to, at, from, a, b]) => {
  const who = 'vector-copy!', dest = vec(to, who), src = vec(from, who);
  const start = seqStart(a, src.length, who), end = seqEnd(b, start, src.length, who);
  const k = seqIndex(at, 0, dest.length - (end - start), who);
  if (dest === src) dest.copyWithin(k, start, end);
  else for (let i = start; i < end; i++) dest[k + (i - start)] = src[i];
  return UNSPEC;
});
D('vector-append', '. vs', 'The vectors joined.', a => a.flatMap(v => vec(v)));
D('vector-grow', 'v n', 'A copy of V with room for N elements.', ([v, n]) => { const c = vec(v).slice(); c.length = n as number; return c; });
D('subvector', 'v start end', 'Part of V.', ([v, a, b]) => vec(v).slice(a as number, b as number));
D('vector-binary-search', 'v key compare', 'Element matching KEY by COMPARE, or #f.', ([v, k, c]) => { let lo = 0, hi = vec(v).length - 1; while (lo <= hi) { const m = (lo + hi) >> 1, r = callProc(c, [k, (v as SchemeValue[])[m]]); if (r === 0) return (v as SchemeValue[])[m]; if ((r as number) < 0) hi = m - 1; else lo = m + 1; } return false; });

/* hash tables */
/* Use Map's value/identity fast path for atoms. Only compounds and characters
   (a host Char need not be interned) need a search. Keep the actual first key for
   iteration; do not serialize keys, which loses identity and mishandles cycles. */
class EqualTable extends Map<SchemeValue, SchemeValue> {
  constructor(copy?: EqualTable) { super(); if (copy) for (const [k, v] of copy) super.set(k, v); }
  private key(k: SchemeValue) {
    if ((structural(k) || k instanceof Char) && !super.has(k))
      for (const other of this.keys()) if (equal(k, other)) return other;
    return k;
  }
  get(k: SchemeValue) { return super.get(this.key(k)); }
  has(k: SchemeValue) { return super.has(this.key(k)); }
  set(k: SchemeValue, v: SchemeValue) { return super.set(this.key(k), v); }
  delete(k: SchemeValue) { return super.delete(this.key(k)); }
}
D('make-hash-table', '. args', 'A new hash table (keys compared with eqv?, strings by value).', () => new Map());
D('make-weak-hash-table', '. args', 'A new hash table that holds its object keys weakly: an entry goes away once nothing else refers to its key. Walking it shows the entries whose keys are still alive.', () => new WeakTable());
D('make-key-weak-eqv-hash-table', '. args', 'A new hash table that holds its object keys weakly.', () => new WeakTable());
pred('weak-hash-table?', x => x instanceof WeakTable);
D('make-equal-hash-table', '', 'A new hash table whose keys are compared with equal?.', () => new EqualTable());
D('make-strong-eqv-hash-table', '', 'A new hash table.', () => new Map());
D('make-string-hash-table', '', 'A new hash table.', () => new Map());
pred('hash-table?', x => x instanceof Map);
D('hash-table-ref', 'table key [fail]', 'Value for KEY, or the result of FAIL.', ([t, k, f]) => { const v = ht(t).get(k); if (v !== undefined) return v; if (f === undefined) throw err('hash-table-ref: no value for key', k); return callProc(f, []); });
D('hash-table-ref/default', 'table key default', 'Value for KEY, or DEFAULT.', ([t, k, d]) => { const v = ht(t).get(k); return v === undefined ? d : v; });
D('hash-ref', 'table key [default]', 'Value for KEY, or DEFAULT (#f).', ([t, k, d]) => { const v = ht(t).get(k); return v === undefined ? opt(d, false) : v; });
D('hash-table-set!', 'table key value', 'Store VALUE under KEY.', ([t, k, v]) => { ht(t).set(k, v); return UNSPEC; });
D('hash-set!', 'table key value', 'Store VALUE under KEY.', ([t, k, v]) => { ht(t).set(k, v); return UNSPEC; });
D('hash-table-delete!', 'table key', 'Remove KEY.', ([t, k]) => { ht(t).delete(k); return UNSPEC; });
D('hash-remove!', 'table key', 'Remove KEY.', ([t, k]) => { ht(t).delete(k); return UNSPEC; });
D('hash-table-contains?', 'table key', '#t if KEY is present.', ([t, k]) => ht(t).has(k));
D('hash-table-exists?', 'table key', '#t if KEY is present.', ([t, k]) => ht(t).has(k));
D('hash-table-count', 'table', 'Number of entries.', ([t]) => ht(t).size);
D('hash-table-size', 'table', 'Number of entries.', ([t]) => ht(t).size);
D('hash-table-keys', 'table', 'List of the keys.', ([t]) => listOf([...ht(t).keys()]));
D('hash-table-values', 'table', 'List of the values.', ([t]) => listOf([...ht(t).values()]));
D('hash-table->alist', 'table', 'The entries as an alist.', ([t]) => listOf([...ht(t)].map(([k, v]) => new Pair(k, v))));
D('hash-table-walk', 'table f', 'Call F with each key and value.', ([t, f]) => { for (const [k, v] of [...ht(t)]) callProc(f, [k, v]); return UNSPEC; });
D('hash-for-each', 'f table', 'Call F with each key and value.', ([f, t]) => { for (const [k, v] of [...ht(t)]) callProc(f, [k, v]); return UNSPEC; });
D('hash-map->list', 'f table', 'List of F applied to each key and value.', ([f, t]) => listOf([...ht(t)].map(([k, v]) => callProc(f, [k, v]))));
D('hash-table-update!', 'table key f [default]', 'Replace the value under KEY with (f value).', ([t, k, f, d]) => { const cur = ht(t).get(k); const base = cur === undefined ? (d === undefined ? (() => { throw err('hash-table-update!: no value for key', k); })() : callProc(d, [])) : cur; (t as Map<SchemeValue, SchemeValue>).set(k, callProc(f, [base])); return UNSPEC; });
D('hash-table-update!/default', 'table key f default', 'Replace the value under KEY with (f value), starting from DEFAULT.', ([t, k, f, d]) => { const cur = ht(t).get(k); (t as Map<SchemeValue, SchemeValue>).set(k, callProc(f, [cur === undefined ? d : cur])); return UNSPEC; });
D('hash-table-clear!', 'table', 'Remove every entry.', ([t]) => { ht(t).clear(); return UNSPEC; });
D('hash-table-copy', 'table', 'A copy with the same key comparison.', ([t]) => {
  const table = ht(t);
  if (table instanceof EqualTable) return new EqualTable(table);
  if (!(table instanceof WeakTable)) return new Map(table);
  const c = new WeakTable();
  for (const [k, v] of table) c.set(k, v);
  return c;
});

/* control */
pred('procedure?', x => typeof x === 'function' || x instanceof Param);
D('values', '. xs', 'Return several values.', a => a.length === 1 ? a[0] : new Values(a));
D('call-with-values', 'producer consumer', 'Call CONSUMER with the values PRODUCER returns.', ([p, c]) => { const v = callProc(p, []); return new TailCall(c, v instanceof Values ? v.vals : [v]); });
interface EscapeTag { ended: boolean }
/* A procedure that returns from the call/ec that owns TAG. That call can wait in another thread for a
   command of this one, whose failure it then sees, so only its end makes the escape an error. */
const escapeProcedure = (tag: EscapeTag) => named(args => {
  if (tag.ended) throw new SchemeError('control-error', 'The call this escape returns from has ended');
  throw new Escape(tag, args);
}, 'escape');
D('call/ec', 'f', 'Call F with an escape procedure that returns from this call.', ([f]) => {
  const tag: EscapeTag = { ended: false };
  const s = sp;
  try { return callProc(f, [escapeProcedure(tag)]); }
  catch (e) { if (e instanceof Escape && e.tag === tag) { sp = s; return e.vals.length === 1 ? e.vals[0] : new Values(e.vals); } throw e; }
  finally { tag.ended = true; }
});
gdef('call-with-escape-continuation', gref('call/ec'));
gdef('call-with-current-continuation', gref('call/ec'));
gdef('call/cc', gref('call/ec'));
D('dynamic-wind', 'before thunk after', 'Call BEFORE, THUNK and AFTER; AFTER also runs if THUNK escapes.', ([b, t, a]) => { callProc(b, []); try { return callProc(t, []); } finally { callProc(a, []); } });
const isPromise = (x: SchemeValue): x is SchemeProcedure => typeof x === 'function' && (x as SchemeProcedure).isPromise === true;
pred('promise?', isPromise);
D('force', 'promise', 'Value of a delayed expression.', ([p]) => isPromise(p) ? (p as () => SchemeValue)() : p);
D('make-promise', 'x', 'X if already a promise, otherwise a promise forced to X.', ([x]) => { if (isPromise(x)) return x; const p = () => x; p.isPromise = true; return p; });
D('make-parameter', 'value [converter]', 'A parameter object; call it to read, parameterize to bind.', ([v, c]) => new Param(c ? callProc(c, [v]) : v, c || null));
D('parameter?', 'x', '#t if X is a parameter.', ([x]) => x instanceof Param);

/* conditions: raise, handlers and condition types */
D('error', 'message . irritants', 'Signal an error. A condition as MESSAGE is raised as it is.', ([m, ...irr]) => signal(m instanceof SchemeError ? m : new SchemeError('error', typeof m === 'string' ? m : write(m), allocatedVector(irr)), false));
D('user-error', 'format . args', 'Signal an error meant for the user.', ([m, ...a]) => signal(new SchemeError('user-error', fmt(str(m, 'user-error'), a), []), false));
D('warn', 'message . irritants', 'Print a warning on the current error port.', ([m, ...irr]) => { errPort().put(';Warning: ' + (typeof m === 'string' ? m : write(m)) + (irr.length ? ' ' + irr.map(x => write(x)).join(' ') : '') + '\n'); return UNSPEC; });
D('raise', 'obj', 'Raise OBJ: the current handler is called with it where it was raised; returning from that handler is an error.', ([o]) => signal(o, false));
D('raise-continuable', 'obj', 'Raise OBJ; the value of the current handler is the value of this call.', ([o]) => signal(o, true));
D('with-exception-handler', 'handler thunk', 'Call THUNK with HANDLER installed: anything raised in it calls HANDLER there, before unwinding, with the outer handlers installed.', ([h, t]) => {
  proc(h, 'with-exception-handler');
  const saved = handlers;
  handlers = { h, js: false, next: saved };
  try { return callProc(t, []); } finally { handlers = saved; }
});
pred('error?', x => isErrorCondition(x), '#t if X is a condition whose type is error or one of its descendants (quit is not an error).');
pred('error-object?', x => x instanceof SchemeError, '#t if X is a condition.');
pred('condition?', x => x instanceof SchemeError, '#t if X is a condition.');
D('error-object-message', 'e', 'Message of the error.', ([e]) => e instanceof SchemeError ? e.message : write(e));
D('error-object-irritants', 'e', 'Irritants of the error.', ([e]) => e instanceof SchemeError ? listOf(e.irritants) : NIL);
D('error-message', 'e', 'Message of the error.', ([e]) => e instanceof SchemeError ? e.message : write(e));
D('error-irritants', 'e', 'Irritants of the error.', ([e]) => e instanceof SchemeError ? listOf(e.irritants) : NIL);
D('error-kind', 'e', 'Kind of the error, a symbol.', ([e]) => e instanceof SchemeError ? intern(e.kind) : intern('unknown'));
D('error-message-string', 'e', 'Message of the error with its irritants.', ([e]) => errorMessage(e));
D('condition/report-string', 'c', 'The report of condition C: its type reporter\'s output, or the message with the irritants.', ([e]) => errorMessage(e));
D('condition/type', 'c', 'The condition type of C.', ([c]) => { if (!(c instanceof SchemeError)) throw typeErr('condition', c, 'condition/type'); return conditionType(c.kind); });
pred('condition-type?', x => x instanceof ConditionType);
const ctype = (x: SchemeValue, who: string): ConditionType => { if (x instanceof ConditionType) return x; if (x instanceof Sym || typeof x === 'string') return conditionType(x); throw typeErr('condition type', x, who); };
D('condition-type/error?', 'type', '#t if TYPE is error or one of its descendants.', ([t]) => ctype(t, 'condition-type/error?').isa('error'));
D('condition-type/name', 'type', 'The name of TYPE, a symbol.', ([t]) => intern(ctype(t, 'condition-type/name').name));
D('condition-type/parent', 'type', 'The parent of TYPE, or #f.', ([t]) => ctype(t, 'condition-type/parent').parent || false);
D('condition-type/generalizations', 'type', 'TYPE and its ancestors, nearest first.', ([t]) => { const out: SchemeValue[] = []; for (let c: ConditionType | null = ctype(t, 'condition-type/generalizations'); c; c = c.parent) out.push(c); return listOf(out); });
D('condition-type', 'name', 'The condition type named NAME (a child of error is made for an unknown name).', ([n]) => ctype(n, 'condition-type'));
D('make-condition-type', 'name parent [reporter]', 'Define the condition type NAME under PARENT (a type or a name, #f for a root). REPORTER, a string or a procedure (condition port), writes its report.', ([n, p, r]) => defineConditionType(sym(n, 'make-condition-type'), p === false || p === undefined ? null : ctype(p, 'make-condition-type'), r || null));
D('make-condition', 'type message . irritants', 'A new condition of TYPE (a type or a name).', ([t, m, ...irr]) => new SchemeError(ctype(t, 'make-condition').name, typeof m === 'string' ? m : write(m), allocatedVector(irr)));
D('condition-is?', 'condition type', '#t if CONDITION is of TYPE (a type or a name) or one of its descendants.', ([c, t]) => conditionIs(c, ctype(t, 'condition-is?').name));
D('condition-predicate', 'type', 'A predicate for conditions of TYPE or its descendants.', ([t]) => { const name = ctype(t, 'condition-predicate').name; return named(([c]) => conditionIs(c, name), name + '?'); });
D('access-condition', 'condition field', 'Field FIELD of CONDITION: message, irritants, type, kind, payload or backtrace.', ([c, f]) => {
  if (!(c instanceof SchemeError)) throw typeErr('condition', c, 'access-condition');
  switch (sym(f, 'access-condition').name) {
    case 'message': return c.message;
    case 'irritants': return listOf(c.irritants);
    case 'type': return conditionType(c.kind);
    case 'kind': return intern(c.kind);
    case 'payload': return c.payload === undefined ? false : c.payload;
    case 'backtrace': return stackFrames(conditionBacktrace(c));
  }
  throw new SchemeError('wrong-type-argument', 'access-condition: no field ' + (f as Sym).name, [f]);
});
D('condition/backtrace', 'condition', 'The stack when CONDITION was signalled (before unwinding), innermost first, as stack frames.', ([c]) => stackFrames(conditionBacktrace(c)));
for (const k of ['user-error', 'wrong-type-argument', 'unbound-variable', 'range-error', 'file-error', 'module-error', 'quit', 'server-only', 'edit-conflict', 'timeout', 'command-interrupted',
  'http-error', 'scheme-interrupt', 'read-error', 'syntax-error', 'divide-by-zero', 'wrong-number-of-arguments', 'assertion-failed', 'recursion-depth', 'control-error'])
  pred(k + '?', x => conditionIs(x, k), `#t if X is a ${k} condition (or of a type descended from ${k}).`);
for (const t of ctypes.values()) gdef('condition-type:' + t.name, t);
macros.set('syntax-error', { kind: 'proc', proc: named(([message, ...args]) => {
  throw new SchemeError('syntax-error', str(message, 'syntax-error'), args.map(strip));
}, 'syntax-error') });
/* (define-condition-type name parent [reporter]): NAME and PARENT are names, not evaluated. Defines
   condition-type:NAME and the predicate NAME?. */
macros.set('define-condition-type', { kind: 'proc', proc: named(args => {
  const [n, p, r] = args;
  if (!isId(n)) throw new SchemeError('syntax-error', 'define-condition-type: expected a name', [strip(n)]);
  const name = baseName(n), parent = p === undefined || p === false ? false : list(S.quote, strip(p));
  const q = intern('quote');
  return list(S.begin,
    list(S.define, intern('condition-type:' + name.name), list(intern('make-condition-type'), list(q, name), parent, r === undefined ? false : r)),
    list(S.define, intern(name.name + '?'), list(intern('condition-predicate'), list(q, name))),
    list(q, name));
}, 'define-condition-type') });

/* restarts */
pred('restart?', x => x instanceof Restart);
D('restart/name', 'restart', 'Name of RESTART, a symbol, or #f.', ([r]) => { if (!(r instanceof Restart)) throw typeErr('restart', r, 'restart/name'); return r.name; });
D('restart/report-string', 'restart', 'What RESTART does, for people.', ([r]) => { if (!(r instanceof Restart)) throw typeErr('restart', r, 'restart/report-string'); return restartReport(r); });
D('compute-restarts', '[condition]', 'The active restarts, innermost first.', () => listOf(computeRestarts()));
D('find-restart', 'name [condition]', 'The innermost active restart named NAME (or RESTART itself if active), or #f.', ([n]) => findRestart(n) || false);
D('invoke-restart', 'restart . args', 'Unwind to RESTART (a restart or a name) and call it with ARGS.', ([r, ...a]) => invokeRestart(r, a));
D('invoke-restart-interactively', 'restart', 'Invoke RESTART with arguments from its interactive procedure (or hooks.restartArgs).', ([r]) => { const rr = findRestart(r); if (!rr) return invokeRestart(r, []); return invokeRestart(rr, restartArgs(rr)); });
for (const [n, doc] of [['abort', 'Invoke the innermost abort restart (back to the command loop).'], ['continue', 'Invoke the innermost continue restart, if any; else return #f.'],
  ['retry', 'Invoke the innermost retry restart, if any; else return #f.'], ['use-value', 'Invoke the innermost use-value restart with VALUE, if any; else return #f.'],
  ['store-value', 'Invoke the innermost store-value restart with VALUE, if any; else return #f.']])
  D(n, n === 'use-value' || n === 'store-value' ? 'value' : '', doc, args => {
    const r = findRestart(intern(n));
    if (r) return invokeRestart(r, args);
    if (n === 'abort') throw new SchemeError('control-error', 'No abort restart is active', []);
    return false;
  });
/* (%restart-case thunk name report interactive procedure ...): call THUNK with the restarts. */
D('%restart-case', 'thunk . specs', 'Call THUNK with restarts established (restart-case expands into this).', ([thunk, ...specs]) => {
  const tag = {}, rs: Restart[] = [];
  for (let i = 0; i + 3 < specs.length; i += 4) rs.push(new Restart(specs[i], specs[i + 1], specs[i + 2], specs[i + 3], tag, false));
  return establish(rs, tag, () => callProc(thunk, []), true);
});
D('%with-simple-restart', 'name thunk format . args', 'Call THUNK with a restart NAME that makes this return #f and #t.', ([n, thunk, f, ...a]) => {
  const tag = {};
  return establish([new Restart(n, typeof f === 'string' ? fmt(f, a) : false, null, () => new Values([false, true]), tag, true)], tag, () => callProc(thunk, []), true);
});
/* (restart-case expr (name (arg...) [:report r] [:interactive i] body...) ...) */
macros.set('restart-case', { kind: 'proc', proc: named(([expr, ...clauses]) => {
  const out: SchemeValue[] = [intern('%restart-case'), list(S.lambda, NIL, expr)];
  for (const cl of clauses) {
    const c = arr(cl);
    if (c.length < 2 || !isId(c[0])) throw new SchemeError('syntax-error', 'restart-case: bad clause ' + write(strip(cl)), [strip(cl)]);
    let k = 2, report: SchemeValue = false, interactive: SchemeValue = false;
    while (k + 1 < c.length && isId(c[k]) && isKeyword(baseName(c[k]))) {
      const kw = baseName(c[k] as SchId).name;
      if (kw === ':report') report = c[k + 1]; else if (kw === ':interactive') interactive = c[k + 1];
      k += 2;
    }
    out.push(list(S.quote, baseName(c[0])), report, interactive, new Pair(S.lambda, new Pair(c[1], listOf(c.slice(k)))));
  }
  return listOf(out);
}, 'restart-case') });
/* (with-simple-restart (name format arg...) body...): #f and #t if the restart is invoked. */
macros.set('with-simple-restart', { kind: 'proc', proc: named(([spec, ...forms]) => {
  const s = arr(spec);
  return listOf([intern('%with-simple-restart'), list(S.quote, baseName(s[0])), new Pair(S.lambda, new Pair(NIL, listOf(forms))), ...s.slice(1)]);
}, 'with-simple-restart') });

/* the shadow stack, from Scheme */
const stackFrames = (fs: SchFrameInfo[] | null) => fs ? listOf(fs.map(f => new StackFrame(f.proc, f.frame, f.loc))) : NIL;
D('stack-backtrace', '', 'The active procedure applications, innermost first, as stack frames.', function sbt() { const fs = backtrace(); return stackFrames(fs.length && fs[0].proc === sbt ? fs.slice(1) : fs); });
pred('stack-frame?', x => x instanceof StackFrame);
D('stack-frame/procedure', 'frame', 'The procedure applied.', ([f]) => (f as StackFrame).proc);
D('stack-frame/location', 'frame', 'Where it was called from: (file line column), or #f.', ([f]) => (f as StackFrame).loc ? list((f as StackFrame).loc!.file === null ? false : (f as StackFrame).loc!.file, (f as StackFrame).loc!.line, (f as StackFrame).loc!.col) : false);
D('stack-frame/environment', 'frame', 'The environment of the application (for eval), or #f for a primitive.', ([f]) => (f as StackFrame).proc && ((f as StackFrame).proc as SchemeProcedure).scope && (f as StackFrame).frame ? new Environment(((f as StackFrame).proc as SchemeProcedure).scope as Scope, (f as StackFrame).frame) : false);
D('source-location', 'obj', 'Where OBJ (a pair read or a compound procedure) comes from: (file line column), or #f.', ([x]) => { const l = sourceLocation(x); return l ? list(l.file === null ? false : l.file, l.line, l.col) : false; });

/* environments */
pred('environment?', x => x instanceof Environment);
gdef('system-global-environment', GLOBAL_ENV);
gdef('user-initial-environment', GLOBAL_ENV);
D('interaction-environment', '', 'The global environment.', () => GLOBAL_ENV);
D('nearest-repl/environment', '', 'The global environment.', () => GLOBAL_ENV);
D('make-environment', '[parent]', 'A new empty environment inside PARENT (default the global one); eval\'s definitions in it stay in it.', ([p]) => {
  const parent = p === undefined || p === false ? GLOBAL_ENV : p;
  if (!(parent instanceof Environment)) throw typeErr('environment', parent, 'make-environment');
  return new Environment(new Scope(parent.view(), []), [parent.frame]);
});
D('eval', 'expr [env]', 'Evaluate EXPR in ENV (default the global environment).', ([x, env]) => evalIn(x, env));
/* The slot of SYM in ENV: [frame, index], or null when it is not bound locally. */
function envSlot(env: SchemeValue, s: SchemeValue): [SchFrame, number] | null {
  if (!(env instanceof Environment)) throw typeErr('environment', env, 'environment');
  const r = lookup(env.view(), s);
  if (!r || r.macro) return null;
  let e = env.frame; for (let d = 0; d < r.depth; d++) e = e![0] as SchFrame;
  return [e!, r.index];
}
D('environment-bound?', 'env symbol', '#t if SYMBOL is bound in ENV.', ([e, s]) => { sym(s, 'environment-bound?'); const sl = envSlot(e, s); return sl ? true : isBound((s as Sym).name); });
D('symbol-bound?', 'env symbol', '#t if SYMBOL is bound in ENV.', ([e, s]) => { sym(s, 'symbol-bound?'); const sl = e instanceof Environment ? envSlot(e, s) : null; return sl ? true : isBound((s as Sym).name); });
D('environment-lookup', 'env symbol', 'The value of SYMBOL in ENV.', ([e, s]) => { sym(s, 'environment-lookup'); const sl = envSlot(e, s); if (sl) { const v = sl[0][sl[1]]; if (v === undefined) throw new SchemeError('unbound-variable', 'Unassigned variable: ' + (s as Sym).name, [s]); return v; } return gref((s as Sym).name); });
D('environment-assign!', 'env symbol value', 'Set SYMBOL in ENV.', ([e, s, v]) => { sym(s, 'environment-assign!'); const sl = envSlot(e, s); if (sl) sl[0][sl[1]] = v; else gset((s as Sym).name, v); return UNSPEC; });
D('environment-define', 'env symbol value', 'Bind SYMBOL in ENV itself.', ([e, s, v]) => { sym(s, 'environment-define'); if (!(e instanceof Environment)) throw typeErr('environment', e, 'environment-define'); const scope = e.view(); if (!scope) { gdef((s as Sym).name, v); return s; } const k = scope.own(s); e.frame![typeof k === 'number' ? k : scope.add(s)] = v; return s; });

/* Features and loading. Only a native desktop host installs hooks.modules. */
const featureList: SchemeValue[] = [];
D('provide', 'feature', 'Record that FEATURE is present.', ([f]) => { sym(f, 'provide'); if (!featureList.includes(f)) featureList.unshift(f); return f; });
D('featurep', 'feature', '#t if FEATURE has been provided.', ([f]) => featureList.includes(f));
D('features', '', 'The features provided, the latest first.', () => listOf(featureList));
gdef('load-path', NIL);
gdoc.set('load-path', 'Directories (strings) require searches for FEATURE.scm or a native module.');
const joinPath = (d: string, f: string) => d === '' || d === '.' ? f : d.endsWith('/') ? d + f : d + '/' + f;
D('load', 'filename [env]', 'Read FILENAME (through the host) and evaluate its forms in ENV.', ([f, env]) => loadFile(str(f, 'load'), env));
function moduleHost() {
  if (!hooks.modules) throw new SchemeError('module-error', 'Native modules are not supported in this runtime');
  return hooks.modules;
}
D('load-module', 'filename', 'Load the native library FILENAME once; return #t. The library runs with the editor’s full rights.', ([f]) => {
  const path = str(f, 'load-module');
  if (!moduleHost().load(path)) throw new SchemeError('module-error', `Cannot find native module: ${path}`, [path]);
  return true;
});
D('require', 'feature [filename]', 'Load FEATURE unless provided. Search load-path for FILENAME, or for FEATURE.scm then a platform module in each directory. A Scheme file must provide FEATURE.', ([f, file]) => {
  const feature = sym(f, 'require');
  if (featureList.includes(f)) return f;
  const explicit = file !== undefined && file !== false;
  const name = explicit ? str(file, 'require') : feature.name + '.scm';
  const nativeFile = explicit && /\.(?:so|dylib)$/i.test(name);
  const modules = nativeFile ? moduleHost() : hooks.modules;
  const absolute = name.startsWith('/') || (nativeFile && /^(?:~\/|[a-z][a-z\d+.-]*:\/\/)/i.test(name));
  const moduleName = modules && !explicit && !/[/\\:\0]/.test(feature.name) ? feature.name + modules.suffix : null;
  const dirs = absolute ? [''] : arr(gbox('load-path').value || NIL).map(d => str(d, 'require'));
  // Hand-placed modules keep load-path precedence. Consult the managed store only as a fallback.
  for (let i = 0; i <= dirs.length; i++) {
    const dir = i < dirs.length ? dirs[i] : explicit ? null : modules?.installedDir?.(feature.name);
    if (dir == null) break;
    const path = joinPath(dir, name);
    if (!nativeFile && hooks.readFile) {
      const text = hooks.readFile(path);
      if (text !== null && text !== undefined && text !== false) {
        for (const x of readAll(String(text), path)) evalForm(x);
        if (!featureList.includes(f)) throw new SchemeError('error', `Loading file ${path} did not provide feature ${feature.name}`, [f]);
        return f;
      }
    }
    const candidate = nativeFile ? path : moduleName === null ? null : joinPath(dir, moduleName);
    if (candidate !== null && modules?.load(candidate)) {
      if (!featureList.includes(f)) featureList.unshift(f);
      return f;
    }
  }
  if (nativeFile) throw new SchemeError('module-error', `Cannot find native module on load-path: ${name}`, [f]);
  throw new SchemeError('file-error', `Cannot open load file: ${name}` + (hooks.readFile ? '' : ' (no file reader is installed)'), [f]);
});
D('procedure-name', 'f', 'Name of the procedure, or #f.', ([f]) => (proc(f, 'procedure-name') as SchemeProcedure).procName || false);
D('procedure-documentation', 'f', 'Docstring of the procedure, or #f.', ([f]) => (proc(f, 'procedure-documentation') as SchemeProcedure).doc || false);
D('procedure-source', 'f', 'Return the retained lambda form of F as Scheme data, or #f if unavailable. Docstrings and interactive declarations are not part of this form.', ([f]) => {
  const src = (proc(f, 'procedure-source') as SchemeProcedure).src;
  return src === undefined ? false : strip(src);
});
D('procedure-arity', 'f', 'Required argument count.', ([f]) => (proc(f) as SchemeProcedure).arity === undefined ? false : (f as SchemeProcedure).arity!);
D('procedure-property', 'f key [default]', 'Property KEY of procedure F.', ([f, k, d]) => { const p = (proc(f, 'procedure-property') as SchemeProcedure).props; const v = p && p.get(k as Sym); return v === undefined ? opt(d, false) : v; });
D('set-procedure-property!', 'f key value', 'Set property KEY of procedure F.', ([f, k, v]) => { proc(f, 'set-procedure-property!'); if (!(f as SchemeProcedure).props) (f as SchemeProcedure).props = new Map(); (f as SchemeProcedure).props!.set(k as Sym, v); return UNSPEC; });
D('set-procedure-name!', 'f name', 'Name procedure F.', ([f, n]) => { const p = proc(f) as SchemeProcedure; p.procName = n instanceof Sym ? n.name : str(n); debugNames.set(p, p.procName); return UNSPEC; });
D('void', '. ignored', 'The unspecified value.', () => UNSPEC);
D('unspecific', '', 'The unspecified value.', () => UNSPEC);
pred('unspecified?', x => x instanceof Unspecified);
pred('default-object?', x => x === false || x === undefined);
D('identity', 'x', 'X.', ([x]) => x);
D('const', 'x', 'A procedure that always returns X.', ([x]) => () => x);
D('compose', '. fs', 'Composition of the procedures.', fs => args => { let v = args.length === 1 ? args[0] : new Values(args); for (let i = fs.length - 1; i >= 0; i--) v = callProc(fs[i], v instanceof Values ? v.vals : [v]); return v; });
D('runtime', '', 'Seconds since the epoch.', () => Date.now() / 1000);
D('real-time', '', 'Milliseconds since the epoch.', () => Date.now());
D('current-time', '', 'Seconds since the epoch.', () => Date.now() / 1000);
const wallDay = 86_400_000, wallLimit = 8.64e15;
// A 400-year shift keeps the Gregorian calendar intact even when the local
// civil label at a Date range endpoint would lie outside the UTC range.
function wallMillis(date: Date, y: number, m: number, d: number, h: number, min: number, s: number) {
  const era = Math.floor(y / 400);
  date.setTime(0);
  date.setUTCFullYear(y - era * 400, m - 1, d);
  return date.getUTCMonth() === m - 1 ? date.setUTCHours(h, min, s, 0) + era * 146097 * wallDay : NaN;
}
function localWallMillis(date: Date) {
  return wallMillis(date, date.getFullYear(), date.getMonth() + 1, date.getDate(),
    date.getHours(), date.getMinutes(), date.getSeconds());
}
D('decode-wall-time', 'instant zone', 'Decode epoch seconds in UTC or the local zone as #(year month day hour minute second offset-minutes).', ([instant, zone]) => {
  if (typeof instant !== 'number' || !(Math.abs(instant) <= wallLimit / 1000) || (zone !== intern('utc') && zone !== intern('local')))
    throw new SchemeError('invalid-wall-time', 'decode-wall-time: invalid instant or zone', allocatedVector([instant, zone]));
  const time = Math.floor(instant) * 1000, date = new Date(time);
  if (zone === intern('utc'))
    return allocatedVector([date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), 0]);
  const y = date.getFullYear(), m = date.getMonth() + 1, d = date.getDate(), h = date.getHours(), min = date.getMinutes(), s = date.getSeconds();
  return allocatedVector([y, m, d, h, min, s, (wallMillis(date, y, m, d, h, min, s) - time) / 60_000]);
});
D('encode-wall-time', 'civil zone disambiguation', 'Encode civil fields as epoch seconds; a fold requires earlier or later, and gaps are refused.', ([civil, zone, policy]) => {
  const utc = zone === intern('utc');
  if ((!utc && zone !== intern('local')) || (policy !== intern('reject') && policy !== intern('earlier') && policy !== intern('later')) ||
      !Array.isArray(civil) || (civil.length !== 6 && civil.length !== 7) ||
      (civil.length === 7 && (typeof civil[6] !== 'number' || !(Math.abs(civil[6]) < 1440))))
    throw new SchemeError('invalid-wall-time', 'encode-wall-time: invalid vector, zone or disambiguation', allocatedVector([civil, zone, policy]));
  for (let i = 0; i < 6; i++) if (!Number.isInteger(civil[i]))
    throw new SchemeError('invalid-wall-time', 'encode-wall-time: expected integer civil fields', allocatedVector([civil]));
  const [y, m, d, h, min, s] = civil as number[];
  if (y < -271821 || y > 275760 || m < 1 || m > 12 || d < 1 || d > 31 || h < 0 || h > 23 || min < 0 || min > 59 || s < 0 || s > 59)
    throw new SchemeError('invalid-wall-time', 'encode-wall-time: civil fields out of range', allocatedVector([civil]));
  const date = new Date(0), wall = wallMillis(date, y, m, d, h, min, s);
  if (!(Math.abs(wall) <= wallLimit + (utc ? 0 : wallDay)))
    throw new SchemeError('invalid-wall-time', 'encode-wall-time: invalid date or instant out of range', allocatedVector([civil, zone]));
  if (utc) return wall / 1000;

  // Native offsets are less than a day and IANA transitions are more than
  // a day apart. Sample both ends and the middle of the candidate window,
  // then round-trip each distinct offset, including historical seconds.
  const start = Math.max(-wallLimit, wall - wallDay), end = Math.min(wallLimit, wall + wallDay);
  let first = Infinity, last = -Infinity, previousOffset = NaN, outside = false;
  for (let t = start;; t = Math.min(t + wallDay, end)) {
    date.setTime(t);
    const offset = localWallMillis(date) - t;
    if (offset !== previousOffset) {
      previousOffset = offset;
      const candidate = wall - offset;
      if (Math.abs(candidate) > wallLimit) outside = true;
      else {
        date.setTime(candidate);
        if (localWallMillis(date) === wall) {
          first = Math.min(first, candidate);
          last = Math.max(last, candidate);
        }
      }
    }
    if (t === end) break;
  }
  if (first === Infinity) {
    if (outside) throw new SchemeError('invalid-wall-time', 'encode-wall-time: instant out of range', allocatedVector([civil, zone]));
    throw new SchemeError('wall-time-gap', 'encode-wall-time: local time does not exist', allocatedVector([civil]));
  }
  if (first !== last && policy === intern('reject'))
    throw new SchemeError('wall-time-fold', 'encode-wall-time: local time is ambiguous', allocatedVector([civil]));
  return (policy === intern('later') ? last : first) / 1000;
});
D('current-seconds', '', 'Seconds since the epoch.', () => Date.now() / 1000);
D('performance-now', '', 'High-resolution milliseconds.', () => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
D('exit', '[code]', 'Not available in the editor.', () => { throw err('exit: the editor cannot exit'); });
D('bound?', 'symbol', '#t if the global variable is bound.', ([s]) => isBound(sym(s, 'bound?').name));
D('global-ref', 'symbol', 'Value of the global variable.', ([s]) => gref(sym(s, 'global-ref').name));
D('global-set!', 'symbol value', 'Set the global variable.', ([s, v]) => { gset(sym(s, 'global-set!').name, v); return UNSPEC; });
D('global-define!', 'symbol value', 'Define the global variable.', ([s, v]) => { gdef(sym(s).name, v); return s; });
D('global-unbind!', 'symbol', 'Make the global variable unbound.', ([s]) => { const b = globals.get(sym(s).name); if (b) b.value = undefined; return UNSPEC; });
D('variable-documentation', 'symbol', 'Docstring of a global variable, or #f.', ([s]) => gdoc.get(sym(s).name) || false);
D('set-variable-documentation!', 'symbol doc', 'Set the docstring of a global variable.', ([s, d]) => { gdoc.set(sym(s).name, str(d)); return UNSPEC; });
D('global-names', '', 'Names of every bound global, sorted.', () => listOf([...globals.entries()].filter(([, b]) => b.value !== undefined).map(([n]) => n).sort()));
D('macro?', 'symbol', '#t if the symbol names a macro.', ([s]) => macros.has(sym(s).name));
D('macroexpand-1', 'form', 'Expand the outermost macro of FORM once.', ([f]) => { if (f instanceof Pair) { const m = macroFor(null, f.car); if (m) return strip(expandMacro(m, f, null)); } return f; });
D('macroexpand', 'form', 'Expand macros at the head of FORM until none apply.', ([f]) => { for (let n = 0; n < 1000; n++) { if (!(f instanceof Pair)) return f; const m = macroFor(null, f.car); if (!m) return strip(f); f = expandMacro(m, f, null); } return strip(f); });
D('breakpoint', '[procedure-or-name ...]', 'Stop on entry to each named procedure during live evaluation. Return the active breakpoint names.', args => configureNames('breakpoint', args, breakpointNames, true));
D('clear-breakpoint', '[procedure-or-name ...]', 'Remove procedure breakpoints. With no arguments remove all of them.', args => configureNames('clear-breakpoint', args, breakpointNames, false));
D('trace', '[procedure-or-name ...]', 'Log each named procedure’s arguments and return values to the current output port. Return the active trace names.', args => configureNames('trace', args, tracedNames, true));
D('untrace', '[procedure-or-name ...]', 'Stop tracing the named procedures. With no arguments stop all tracing.', args => configureNames('untrace', args, tracedNames, false));

/* input and output: textual ports (R7RS), strings and the message area */
/* The console ports write through hooks.output (and hooks.errorOutput), read when written to. */
const consolePort = makeOutputPort(s => { if (hooks.output) hooks.output(s); }, 'console');
const consoleErrorPort = makeOutputPort(s => { const f = hooks.errorOutput || hooks.output; if (f) f(s); }, 'console-error');
const emptyInput = makeStringInputPort('', 'console-input');
const curOut = new Param(consolePort, null, 'current-output-port');
const curErr = new Param(consoleErrorPort, null, 'current-error-port');
const curIn = new Param(emptyInput, null, 'current-input-port');
gdef('current-output-port', curOut); gdef('current-error-port', curErr); gdef('current-input-port', curIn);
const outPort = (p: SchemeValue, who: string): Port => { if (p === undefined || p === true) return curOut.value as Port; if (p instanceof Port && p.output) return p; throw typeErr('output port', p, who); };
const inPort = (p: SchemeValue, who: string): Port => { if (p === undefined) return curIn.value as Port; if (p instanceof Port && p.input) return p; throw typeErr('input port', p, who); };
const errPort = () => curErr.value instanceof Port ? curErr.value : consolePort;
const openIn = (p: Port, who: string) => { if (!p.open) throw new SchemeError('wrong-type-argument', who + ': the port is closed', [p]); return p; };
/* Call THUNK with the current output port bound to PORT. */
function withOutputTo<T>(port: SchemeValue, thunk: () => T): T { const old = curOut.value; curOut.value = port; try { return thunk(); } finally { curOut.value = old; } }
pred('port?', x => x instanceof Port); pred('input-port?', x => x instanceof Port && x.input); pred('output-port?', x => x instanceof Port && x.output);
pred('textual-port?', x => x instanceof Port); pred('binary-port?', () => false);
D('input-port-open?', 'port', '#t if PORT is open.', ([p]) => inPort(p, 'input-port-open?').open);
D('output-port-open?', 'port', '#t if PORT is open.', ([p]) => outPort(p, 'output-port-open?').open);
const port = (p: SchemeValue, who: string): Port => { if (p instanceof Port) return p; throw typeErr('port', p, who); };
for (const n of ['close-port', 'close-input-port', 'close-output-port']) D(n, 'port', 'Close PORT.', ([p]) => { port(p, n).open = false; return UNSPEC; });
D('call-with-port', 'port proc', 'Call PROC with PORT; close it only on a normal return.', ([p, f]) => {
  const io = port(p, 'call-with-port'), result = callProc(f, [io]); io.open = false; return result;
});
D('open-input-string', 'string', 'An input port reading STRING.', ([s]) => makeStringInputPort(str(s, 'open-input-string')));
D('open-output-string', '', 'An output port collecting what is written to it; see get-output-string.', () => makeStringOutputPort());
D('get-output-string', 'port', 'What has been written to a string output PORT.', ([p]) => { if (!(p instanceof Port) || !p.chunks) throw typeErr('string output port', p, 'get-output-string'); return p.string(); });
D('with-output-to-string', '[thunk]', 'What THUNK writes to the current output port, as a string.', ([t]) => { const p = makeStringOutputPort(); if (t !== undefined) withOutputTo(p, () => callProc(t, [])); return p.string(); });
D('call-with-output-string', 'proc', 'What PROC writes to the port it is called with, as a string.', ([f]) => { const p = makeStringOutputPort(); callProc(f, [p]); return p.string(); });
D('with-input-from-string', 'string thunk', 'Call THUNK with the current input port reading STRING.', ([s, t]) => { const old = curIn.value; curIn.value = makeStringInputPort(str(s, 'with-input-from-string')); try { return callProc(t, []); } finally { curIn.value = old; } });
D('read-char', '[port]', 'The next character of PORT, or the eof object.', ([p]) => { p = openIn(inPort(p, 'read-char'), 'read-char'); if ((p as Port).pos >= (p as Port).text.length) return EOF; const c = (p as Port).text.codePointAt((p as Port).pos)!; (p as Port).pos += c > 0xffff ? 2 : 1; return mkchar(c); });
D('peek-char', '[port]', 'The next character of PORT without reading it, or the eof object.', ([p]) => { p = openIn(inPort(p, 'peek-char'), 'peek-char'); return (p as Port).pos >= (p as Port).text.length ? EOF : mkchar((p as Port).text.codePointAt((p as Port).pos)!); });
D('char-ready?', '[port]', '#t if a character can be read from PORT without waiting.', ([p]) => { inPort(p, 'char-ready?'); return true; });
D('read-line', '[port]', 'The next line of PORT without its newline, or the eof object.', ([p]) => {
  p = openIn(inPort(p, 'read-line'), 'read-line');
  if ((p as Port).pos >= (p as Port).text.length) return EOF;
  let j = (p as Port).text.indexOf('\n', (p as Port).pos); if (j < 0) j = (p as Port).text.length;
  const line = (p as Port).text.slice((p as Port).pos, j); (p as Port).pos = Math.min(j + 1, (p as Port).text.length); return line;
});
D('read-string', 'k [port]', 'The next K characters of PORT (fewer at its end), or the eof object.', ([k, p]) => {
  if (k instanceof Port) [k, p] = [p, k];   // MIT's (read-string port k) order too
  p = openIn(inPort(p, 'read-string'), 'read-string'); int(k, 'read-string');
  if ((p as Port).pos >= (p as Port).text.length) return EOF;
  /* K characters, not UTF-16 units: a character outside the BMP is two units and is never split. */
  const t = (p as Port).text; let j = (p as Port).pos;
  for (let n = 0; n < (k as number) && j < t.length; n++) j += t.codePointAt(j)! > 0xffff ? 2 : 1;
  const s = t.slice((p as Port).pos, j); (p as Port).pos = j; return s;
});
/* (read [port]) reads a datum from PORT; (read string) reads one from STRING, as before. */
D('read', '[port-or-string]', 'Read one datum from PORT (the current input port), or from a string.', ([s]) => {
  if (typeof s === 'string') return read(s);
  const p = openIn(inPort(s, 'read'), 'read');
  const r = reader(p.text, p.file, p.foldCase); r.pos = p.pos;
  const v = r.done ? EOF : r.form(); p.pos = r.pos; p.foldCase = r.foldCase; return v;
});
D('write-string', 'string [port start end]', 'Write the characters of STRING (from START to END) to PORT.', ([s, p, a, b]) => { outPort(p, 'write-string').put(stringSlice(s, a, b, 'write-string')); return UNSPEC; });
D('write-char', 'char [port]', 'Write CHAR to PORT.', ([c, p]) => { outPort(p, 'write-char').put(String.fromCodePoint(chr(c, 'write-char').code)); return UNSPEC; });
D('write-u8', 'byte [port]', 'Not supported: ports are textual.', () => { throw new SchemeError('wrong-type-argument', 'write-u8: ports are textual', []); });
D('flush-output', '[port]', 'Nothing to do: ports are not buffered.', ([p]) => { outPort(p, 'flush-output'); return UNSPEC; });
gdef('flush-output-port', gref('flush-output'));
D('fresh-line', '[port]', 'Start a new line on PORT unless it is at the start of one.', ([p]) => { p = outPort(p, 'fresh-line'); if ((p as Port).last !== 10) (p as Port).put('\n'); return UNSPEC; });
D('object->string', 'obj', 'Printed form of OBJ, like write.', ([x]) => write(x));
D('display->string', 'obj', 'Printed form of OBJ, like display.', ([x]) => display(x));
D('string-pad', 's n', 'S padded on the right to N characters.', ([s, n]) => str(s).padEnd(n as number));
/* format: ~a ~s ~d ~% ~~ (Scheme) and %s %S %d %c %x %f %g %%. */
function fmt(f: string, args: SchemeValue[]) {
  let k = 0;
  return f.replace(/~([asd%~])|%(-?)(0?)(\d*)(?:\.(\d+))?([sSdcxXofg%])/g, (m: string, t: string | undefined, left: string, zero: string, w: string, prec: string | undefined, c: string | undefined) => {
    if (t) { if (t === '%') return '\n'; if (t === '~') return '~'; const a = args[k++]; return t === 'a' ? display(a) : t === 's' ? write(a) : display(a); }
    if (c === '%') return '%';
    const a = args[k++]; let out!: string;
    switch (c) {
      case 's': out = display(a); break; case 'S': out = write(a); break;
      case 'd': out = typeof a === 'bigint' ? a.toString() : String(Math.trunc(num(a, 'format'))); break; case 'c': out = a instanceof Char ? cs(a) : String.fromCodePoint(num(a)); break;
      case 'x': out = numx(a, 'format').toString(16); break; case 'X': out = numx(a, 'format').toString(16).toUpperCase(); break; case 'o': out = numx(a, 'format').toString(8); break;
      case 'f': out = num(a).toFixed(prec ? +prec : 6); break;
      case 'g': out = String(Number(num(a).toPrecision(prec === undefined ? 6 : Math.max(1, +prec)))); break;
    }
    if (prec && c === 's') out = out.slice(0, +prec);
    if (w) {
      if (left) out = out.padEnd(+w);
      else if (zero && 'dxXofg'.includes(c!)) { const sign = out[0] === '-' ? '-' : ''; out = sign + out.slice(sign.length).padStart(+w - sign.length, '0'); }
      else out = out.padStart(+w);
    }
    return out;
  });
}
D('format', 'destination format . args', 'Format ARGS: ~a ~s ~% or %s %S %d %c %x %f %g. %g rounds to significant digits (default 6). DESTINATION #f returns the string, #t writes to the current output port, a port writes to it; a format string first returns the string.', ([d, ...a]) => {
  if (typeof d === 'string') return fmt(d, a);
  const s = fmt(str(a[0], 'format'), a.slice(1));
  if (d === false) return s;
  outPort(d, 'format').put(s);
  return UNSPEC;
});
D('string-format', 'format . args', 'Format ARGS into the string.', ([f, ...a]) => fmt(str(f), a));
D('display', 'obj [port]', 'Print OBJ for people.', ([x, p]) => { outPort(p, 'display').put(display(x)); return UNSPEC; });
D('write', 'obj [port]', 'Write OBJ, using datum labels if it contains a cycle.', ([x, p]) => { outPort(p, 'write').put(write(x)); return UNSPEC; });
D('write-preview', 'value [limit]', 'Return a bounded string without executing user printers; LIMIT defaults to 240 characters.', ([v, n]) => writePreview(v, n === undefined ? undefined : int(n, 'write-preview')));
D('write-shared', 'obj [port]', 'Write OBJ, labeling shared pairs and vectors.', ([x, p]) => { outPort(p, 'write-shared').put(write(x, false, 'shared')); return UNSPEC; });
D('write-simple', 'obj [port]', 'Write OBJ without datum labels; circular data signals an error.', ([x, p]) => { outPort(p, 'write-simple').put(write(x, false, 'simple')); return UNSPEC; });
D('newline', '[port]', 'Print a newline.', ([p]) => { outPort(p, 'newline').put('\n'); return UNSPEC; });
D('write-line', 'obj [port]', 'Print OBJ and a newline.', ([x, p]) => { outPort(p, 'write-line').put(write(x) + '\n'); return UNSPEC; });
D('pp', 'obj [port]', 'Print OBJ.', ([x, p]) => { outPort(p, 'pp').put(write(x) + '\n'); return UNSPEC; });
D('read-from-string', 'string [start]', 'Read one datum from STRING; return it and the end index as two values.', ([s, st]) => { const r = reader(str(s)); r.pos = opt(st, 0) as number; const v = r.form(); return new Values([v, r.pos]); });
D('parse-json', 'string', 'Parse JSON as Scheme data. Objects are alists with string keys, arrays are lists, and null and false are #f.', ([s]) => {
  const text = str(s, 'parse-json');
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw err('parse-json: invalid JSON'); }
  const convert = (v: unknown): SchemeValue => {
    if (v === null) return false;
    if (Array.isArray(v)) return listOf(v.map(convert));
    if (typeof v === 'object') return listOf(Object.entries(v).map(([k, value]) => cons(k, convert(value))));
    return v as string | number | boolean;
  };
  return convert(data);
});
D('read-all', 'string [file]', 'Read every datum from STRING as a list.', ([s, f]) => listOf(readAll(str(s), f === undefined || f === false ? null : str(f, 'read-all'))));
pred('eof-object?', x => x === EOF);
D('eof-object', '', 'The end-of-file object.', () => EOF);
D('set-record-type-printer!', 'type printer', 'Print records of TYPE by calling (PRINTER record port); #f restores the default.', ([t, p]) => { if (!(t instanceof RecordType)) throw typeErr('record type', t, 'set-record-type-printer!'); t.printer = p || null; return UNSPEC; });
pred('record?', x => x instanceof Record);
D('record-type-descriptor', 'record', 'The type of RECORD.', ([r]) => { if (!(r instanceof Record)) throw typeErr('record', r, 'record-type-descriptor'); return r.type; });
D('record-type-name', 'type', 'The name of record TYPE, a symbol.', ([t]) => { if (!(t instanceof RecordType)) throw typeErr('record type', t, 'record-type-name'); return intern(t.name); });
D('object-hash', 'obj', 'A number for OBJ (the one it prints with), or #f for an immediate value.', ([x]) => objectHash(x));

/* regular expressions over JS syntax, used by the editor's search code and string utilities */
D('regexp', 'pattern [flags]', 'A compiled JavaScript regular expression.', ([p, f]) => { try { return new RegExp(str(p, 'regexp'), opt(f, 'u') as string); } catch (e) { throw err('regexp: ' + (e as Error).message); } });
pred('regexp?', x => x instanceof RegExp);
D('regexp-match', 'regexp s [start]', 'List of the match and its groups, or #f.', ([r, s, st]) => { const rx = new RegExp((r as RegExp).source, (r as RegExp).flags.includes('g') ? (r as RegExp).flags : (r as RegExp).flags + 'g'); rx.lastIndex = opt(st, 0) as number; const m = rx.exec(str(s)); return m ? listOf([...m].map(g => g === undefined ? false : g)) : false; });
D('regexp-match-index', 'regexp s [start]', 'Index of the match, or #f.', ([r, s, st]) => { const rx = new RegExp((r as RegExp).source, (r as RegExp).flags.includes('g') ? (r as RegExp).flags : (r as RegExp).flags + 'g'); rx.lastIndex = opt(st, 0) as number; const m = rx.exec(str(s)); return m ? m.index : false; });
D('regexp-replace', 'regexp s replacement', 'S with every match replaced (replacement may be a string with $1 or a procedure).', ([r, s, rep]) => str(s).replace(new RegExp((r as RegExp).source, (r as RegExp).flags.includes('g') ? (r as RegExp).flags : (r as RegExp).flags + 'g'), (typeof rep === 'string' ? rep : (...m: string[]) => display(callProc(rep, [m[0], ...m.slice(1, typeof m[m.length - 1] === 'object' ? -3 : -2).map(g => g === undefined ? false : g)]))) as string));
D('regexp-split', 'regexp s', 'S split at every match.', ([r, s]) => listOf(str(s).split(r as RegExp)));
D('regexp-quote', 's', 'S with regexp metacharacters escaped.', ([s]) => str(s).replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&'));

/* ---------- generator variants of the higher-order primitives (R4.38) ---------- */
/* In generator mode a primitive that calls a procedure runs its .gen variant, so the procedure can
   hold the thread. Primitives without one (sort's comparator, assoc's equality, regexp-replace's
   procedure) call back into Scheme in place; such a callback cannot block. */
const G = (name: string, gen: (args: SchemeValue[]) => SchemeGen) => {
  const p = gref(name) as SchemeProcedure; p.gen = gen; p.slicesCalls = true;
};
G('map', function* ([f, ...ls]) {
  if (ls.length === 1) {
    const out = arr(ls[0]);
    for (let i = 0; i < out.length; i++) out[i] = yield* applyG(f, [out[i]]);
    return listOf(out);
  }
  const n = shortestList(ls, 'map'), out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = yield* applyG(f, nextListRow(ls));
  return listOf(out);
});
G('for-each', function* ([f, ...ls]) {
  if (ls.length === 1) { for (const x of arr(ls[0])) yield* applyG(f, [x]); }
  else { const n = shortestList(ls, 'for-each'); for (let i = 0; i < n; i++) yield* applyG(f, nextListRow(ls)); }
  return UNSPEC;
});
G('append-map', function* ([f, ...ls]) { const out: SchemeValue[] = []; for (const row of callRows(ls, 'append-map')) for (const y of arr(yield* applyG(f, row))) out.push(y); return listOf(out); });
G('filter-map', function* ([f, ...ls]) { const out: SchemeValue[] = []; for (const row of callRows(ls, 'filter-map')) { const v = yield* applyG(f, row); if (v !== false) out.push(v); } return listOf(out); });
for (const name of ['filter', 'remove']) {
  const keepTrue = name === 'filter';
  G(name, function* ([p, l]) {
    const items = arr(l); // snapshot before calling user code; compact that copy in place
    let kept = 0;
    for (let i = 0; i < items.length; i++) {
      const x = items[i];
      if (((yield* applyG(p, [x])) !== false) === keepTrue) items[kept++] = x;
    }
    items.length = kept;
    return listOf(items);
  });
}
G('partition', function* ([p, l]) { const a: SchemeValue[] = [], b: SchemeValue[] = []; for (const x of arr(l)) ((yield* applyG(p, [x])) !== false ? a : b).push(x); return new Values([listOf(a), listOf(b)]); });
G('reduce', function* ([f, init, l]) { const a = arr(l); if (!a.length) return init; let acc = a[0]; for (let i = 1; i < a.length; i++) acc = yield* applyG(f, [a[i], acc]); return acc; });
G('fold', function* ([f, init, ...ls]) {
  let acc = init;
  if (ls.length === 1) {
    for (const x of arr(ls[0])) acc = yield* applyG(f, [x, acc]);
  } else {
    const as = ls.map(l => arr(l)), n = minLen(as);
    for (let i = 0; i < n; i++) acc = yield* applyG(f, [...as.map(a => a[i]), acc]);
  }
  return acc;
});
G('fold-left', function* ([f, init, ...ls]) { const as = ls.map(l => arr(l)), n = minLen(as); let acc = init; for (let i = 0; i < n; i++) acc = yield* applyG(f, [acc, ...as.map(a => a[i])]); return acc; });
G('fold-right', function* ([f, init, ...ls]) { const as = ls.map(l => arr(l)); let acc = init; for (let i = minLen(as) - 1; i >= 0; i--) acc = yield* applyG(f, [...as.map(a => a[i]), acc]); return acc; });
G('find', function* ([p, l]) { for (const x of arr(l)) if ((yield* applyG(p, [x])) !== false) return x; return false; });
G('find-tail', function* ([p, l]) { let c = l; while (c instanceof Pair) { if ((yield* applyG(p, [c.car])) !== false) return c; c = c.cdr; } return false; });
G('any', function* ([p, ...ls]) { const as = ls.map(l => arr(l)); const n = minLen(as); for (let i = 0; i < n; i++) { const v = yield* applyG(p, as.map(a => a[i])); if (v !== false) return v; } return false; });
G('every', function* ([p, ...ls]) { const as = ls.map(l => arr(l)); const n = minLen(as); let v: SchemeValue = true; for (let i = 0; i < n; i++) { v = yield* applyG(p, as.map(a => a[i])); if (v === false) return false; } return v; });
G('count', function* ([p, ...ls]) { let n = 0; for (const row of callRows(ls, 'count')) if ((yield* applyG(p, row)) !== false) n++; return n; });
G('take-while', function* ([p, l]) { const out: SchemeValue[] = []; for (const x of arr(l)) { if ((yield* applyG(p, [x])) === false) break; out.push(x); } return listOf(out); });
G('drop-while', function* ([p, l]) { let c = l; while (c instanceof Pair && (yield* applyG(p, [c.car])) !== false) c = c.cdr; return c; });
G('apply', function* ([f, ...a]) { return new TailCall(f, a.length ? a.slice(0, -1).concat(arr(a[a.length - 1])) : []); });
G('vector-map', function* ([f, ...vs]) { const n = shortestVector(vs, 'vector-map'), out = new Array(n); for (let i = 0; i < n; i++) out[i] = yield* applyG(f, vectorRow(vs, i)); return allocatedVector(out); });
G('vector-for-each', function* ([f, ...vs]) { const n = shortestVector(vs, 'vector-for-each'); for (let i = 0; i < n; i++) yield* applyG(f, vectorRow(vs, i)); return UNSPEC; });
G('string-for-each', function* ([f, ...ss]) { for (const row of stringRows(ss, 'string-for-each')) yield* applyG(f, row); return UNSPEC; });
G('string-map', function* ([f, ...ss]) { let out = ''; for (const row of stringRows(ss, 'string-map')) out += mappedText(yield* applyG(f, row)); return out; });
G('hash-table-walk', function* ([t, f]) { for (const [k, v] of [...ht(t)]) yield* applyG(f, [k, v]); return UNSPEC; });
G('hash-for-each', function* ([f, t]) { for (const [k, v] of [...ht(t)]) yield* applyG(f, [k, v]); return UNSPEC; });
G('hash-map->list', function* ([f, t]) { const out: SchemeValue[] = []; for (const [k, v] of [...ht(t)]) out.push(yield* applyG(f, [k, v])); return listOf(out); });
G('hash-table-update!', function* ([t, k, f, d]) { const cur = ht(t).get(k); if (cur === undefined && d === undefined) throw err('hash-table-update!: no value for key', k); const base = cur === undefined ? yield* applyG(d, []) : cur; (t as Map<SchemeValue, SchemeValue>).set(k, yield* applyG(f, [base])); return UNSPEC; });
G('hash-table-update!/default', function* ([t, k, f, d]) { const cur = ht(t).get(k); (t as Map<SchemeValue, SchemeValue>).set(k, yield* applyG(f, [cur === undefined ? d : cur])); return UNSPEC; });
G('call-with-values', function* ([p, c]) { const v = yield* applyG(p, []); return new TailCall(c, v instanceof Values ? v.vals : [v]); });
G('call/ec', function* ([f]) {
  const tag: EscapeTag = { ended: false };
  const s = sp;
  try { return yield* applyG(f, [escapeProcedure(tag)]); }
  catch (e) { if (e instanceof Escape && e.tag === tag) { sp = s; return e.vals.length === 1 ? e.vals[0] : new Values(e.vals); } throw e; }
  finally { tag.ended = true; }
});
G('dynamic-wind', function* ([b, t, a]) {
  yield* applyG(b, []);
  let value: SchemeValue;
  try { value = yield* applyG(t, []); }
  catch (e) {
    // A matched guard unwinds with its private jump; an uncaught condition unwinds as itself.
    const outer = TS.inCommandQuitCleanup;
    if (!outer && (isCommandQuit(e) || ((e instanceof Unwind || e instanceof Escape) && e.commandQuit))) {
      TS.inCommandQuitCleanup = true;
      try { yield* applyG(a, []); } finally { TS.inCommandQuitCleanup = outer; }
    } else yield* applyG(a, []);
    throw e;
  }
  yield* applyG(a, []);
  return value;
});
G('force', function* ([p]) { if (isPromise(p)) return p.gen ? yield* (p.gen as () => SchemeGen)() : (p as () => SchemeValue)(); return p; });
G('with-exception-handler', function* ([h, t]) { proc(h, 'with-exception-handler'); const saved = handlers; handlers = { h, js: false, next: saved }; try { return yield* applyG(t, []); } finally { handlers = saved; } });
G('error', function* ([m, ...irr]) { return yield* signalG(m instanceof SchemeError ? m : new SchemeError('error', typeof m === 'string' ? m : TS.liveEvaluation ? writePreview(m) : write(m), allocatedVector(irr)), false); });
G('user-error', function* ([m, ...a]) { return yield* signalG(new SchemeError('user-error', fmt(str(m, 'user-error'), a), []), false); });
G('raise', function* ([o]) { return yield* signalG(o, false); });
G('raise-continuable', function* ([o]) { return yield* signalG(o, true); });
G('%restart-case', function* ([thunk, ...specs]) {
  const tag = {}, rs: Restart[] = [];
  for (let i = 0; i + 3 < specs.length; i += 4) rs.push(new Restart(specs[i], specs[i + 1], specs[i + 2], specs[i + 3], tag, false));
  return yield* establishG(rs, tag, function* () { return yield* applyG(thunk, []); });
});
G('%with-simple-restart', function* ([n, thunk, f, ...a]) {
  const tag = {};
  return yield* establishG([new Restart(n, typeof f === 'string' ? fmt(f, a) : false, null, () => new Values([false, true]), tag, true)], tag, function* () { return yield* applyG(thunk, []); });
});
G('eval', function* ([x, env]) { return yield* evalInG(x, env); });
G('load', function* ([f, env]) { return yield* loadFileG(str(f, 'load'), env); });
G('call-with-port', function* ([p, f]) {
  const io = port(p, 'call-with-port'), result = yield* applyG(f, [io]); io.open = false; return result;
});
G('with-output-to-string', function* ([t]) { const p = makeStringOutputPort(); if (t !== undefined) yield* withDynG(curOut, p, function* () { return yield* applyG(t, []); }); return p.string(); });
G('call-with-output-string', function* ([f]) { const p = makeStringOutputPort(); yield* applyG(f, [p]); return p.string(); });
G('with-input-from-string', function* ([s, t]) { return yield* withDynG(curIn, makeStringInputPort(str(s, 'with-input-from-string')), function* () { return yield* applyG(t, []); }); });

/* standard macros written in Scheme itself */
const PRELUDE = `
(define-syntax let*-values
  (syntax-rules ()
    ((_ () body ...) (let () body ...))
    ((_ (binding rest ...) body ...)
     (let-values (binding) (let*-values (rest ...) body ...)))))
(define-syntax while
  (syntax-rules ()
    ((_ test body ...) (let loop () (when test body ... (loop))))))
(define-syntax until
  (syntax-rules ()
    ((_ test body ...) (let loop () (unless test body ... (loop))))))
(define-syntax dolist
  (syntax-rules ()
    ((_ (var list) body ...) (for-each (lambda (var) body ...) list))
    ((_ (var list result) body ...) (begin (for-each (lambda (var) body ...) list) result))))
(define-syntax dotimes
  (syntax-rules ()
    ((_ (var n) body ...) (let ((limit n)) (do ((var 0 (+ var 1))) ((>= var limit)) body ...)))
    ((_ (var n result) body ...) (let ((limit n)) (do ((var 0 (+ var 1))) ((>= var limit) result) body ...)))))
(define-syntax push!
  (syntax-rules () ((_ x place) (set! place (cons x place)))))
(define-syntax pop!
  (syntax-rules () ((_ place) (let ((top (car place))) (set! place (cdr place)) top))))
(define-syntax inc!
  (syntax-rules () ((_ place) (set! place (+ place 1))) ((_ place n) (set! place (+ place n)))))
(define-syntax dec!
  (syntax-rules () ((_ place) (set! place (- place 1))) ((_ place n) (set! place (- place n)))))
(define-syntax swap!
  (syntax-rules () ((_ a b) (let ((tmp a)) (set! a b) (set! b tmp)))))
(define-syntax assert-type
  (syntax-rules () ((_ pred x) (unless (pred x) (error "Wrong type:" 'pred x)))))
(define-syntax unwind-protect
  (syntax-rules () ((_ body cleanup ...) (dynamic-wind (lambda () #f) (lambda () body) (lambda () cleanup ...)))))
(define-syntax ignore-errors
  (syntax-rules () ((_ body ...) (guard (e (#t #f)) body ...))))
(define-syntax condition-case
  (syntax-rules (error)
    ((_ var body (error handler ...)) (guard (var (#t handler ...)) body))))
(define-syntax catch
  (syntax-rules () ((_ tag body ...) (call/ec (lambda (k) (parameterize ((%catch-tags (cons (cons tag k) (%catch-tags)))) body ...))))))
(define %catch-tags (make-parameter '()))
(define (throw tag . vals)
  (let ((entry (assq tag (%catch-tags))))
    (if entry (apply (cdr entry) vals) (error "No catch for tag:" tag))))
(define-syntax let1
  (syntax-rules () ((_ var val body ...) (let ((var val)) body ...))))
(define-syntax if-let
  (syntax-rules () ((_ (var val) then else) (let ((var val)) (if var then else))) ((_ (var val) then) (let ((var val)) (if var then)))))
(define-syntax when-let
  (syntax-rules () ((_ (var val) body ...) (let ((var val)) (when var body ...)))))
(define-syntax and-let*
  (syntax-rules ()
    ((_ () body ...) (begin body ...))
    ((_ ((var val) rest ...) body ...) (let ((var val)) (if var (and-let* (rest ...) body ...) #f)))
    ((_ ((expr) rest ...) body ...) (if expr (and-let* (rest ...) body ...) #f))))
(define-syntax ->
  (syntax-rules ()
    ((_ x) x)
    ((_ x (f args ...) rest ...) (-> (f x args ...) rest ...))
    ((_ x f rest ...) (-> (f x) rest ...))))
(define-syntax ->>
  (syntax-rules ()
    ((_ x) x)
    ((_ x (f args ...) rest ...) (->> (f args ... x) rest ...))
    ((_ x f rest ...) (->> (f x) rest ...))))
(define-syntax define-inline (syntax-rules () ((_ head body ...) (define head body ...))))
(define (assoc-ref alist key . default)
  (let ((p (assoc key alist))) (if p (cdr p) (if (pair? default) (car default) #f))))
(define (alist-copy a) (map (lambda (p) (if (pair? p) (cons (car p) (cdr p)) p)) a))
(define (alist-delete key alist) (remove (lambda (p) (and (pair? p) (equal? (car p) key))) alist))
(define (string-empty? s) (string-null? s))
(define (char-blank? c) (or (char=? c #\\space) (char=? c #\\tab)))
(define (list-tabulate n f) (map f (iota n)))
(define (flatten x) (cond ((null? x) '()) ((pair? x) (append (flatten (car x)) (flatten (cdr x)))) (else (list x))))
(define (assq-del alist key) (remove (lambda (p) (and (pair? p) (eq? (car p) key))) alist))
(define (string-join* sep . strings) (string-join strings sep))
(define (boolean->string b) (if b "#t" "#f"))
(define (vector-index pred v) (let loop ((i 0)) (cond ((>= i (vector-length v)) #f) ((pred (vector-ref v i)) i) (else (loop (+ i 1))))))
(define (exact-nonnegative-integer? x) (and (exact-integer? x) (>= x 0)))
(define (char-ascii? c) (< (char->integer c) 128))
(define (string-search-char s ch) (string-index s ch))
`;
evalString(PRELUDE);

/* ---------- exports ---------- */
const Scheme = {
  Sym, Alias, Pair, Char, Nil, Param, Record, RecordType, Values, Box, SchemeError, Raise, Escape, TailCall, Unspecified,
  NIL, UNSPEC, EOF, intern, gensym, mkchar, isKeyword, cons, list, listOf, arr, isList, car, cdr, truthy,
  read, readAll, reader, readInput, write, writePreview, display, writeString, eqv, equal, globals, macros, gbox, gref, gset, gdef, isBound, gdoc,
  debugText, debugProcName, debugParts, debugVector, debugLocals, debugRecordName, inspectorSlot, inspectorGetter,
  aproposBindingSlot, defineBindingValue, aproposProcField, trackAproposProcedure, setInteractive,
  callProc, def, D, named, arity, comp, evalForm, evalString, errorMessage, fmt, hooks, strip, typeErr, err,
  num, int, str, sym, chr, vec, proc, opt, watchdog, lookup, Scope, baseName, scanClosure,
  // numbers (R4.3)
  numx, isNumber, isExactInt, add, sub, mul, div, quotient, remainder, modulo, expt, exact: exactOf, inexact, parseNumber,
  // ports (R4.4)
  Port, makeOutputPort, makeStringOutputPort, makeStringInputPort, consolePort, currentOutputPort: curOut, currentErrorPort: curErr, currentInputPort: curIn, withOutputTo,
  // environments and loading (R4.5, R4.10)
  Environment, globalEnvironment: GLOBAL_ENV, evalIn, loadFile, readFileText, features: featureList,
  // source locations (R4.6)
  sourceLocation, SrcLoc,
  // hash tables and printing (R4.7, R4.8)
  WeakTable, EqualTable, objectHash,
  // conditions, handlers, restarts (R4.31-R4.33)
  ConditionType, conditionType, defineConditionType, conditionIs, isErrorCondition, conditionReportString: errorMessage,
  signal, withHandler, DECLINE, Restart, withRestarts, computeRestarts, findRestart, invokeRestart, restartArgs, restartReport, Unwind,
  // the shadow stack (R4.34)
  backtrace: () => backtrace(), conditionBacktrace, resetStack, stackDepth: () => sp - 1, setMaxDepth, get maxDepth() { return MAX_DEPTH; }, shadowStack: SHADOW,
  // generator mode and threads (R4.38-R4.40)
  setMode, get mode() { return GEN ? 'gen' : 'direct'; }, Block, Suspend, PREEMPT, applyG, evalFormG, evalInG, loadFileG, signalG, establishG, withRestartsG, unwoundG,
  driveSync, ThreadState, switchTo, get threadState() { return TS; }, bindDyn, withDynG, withThreadDynamics, isPrimitive, tick,
  canSuspendHere,
  createStepper, StepPause, Interrupt, isUnwind: Unwind.has, liveErrorMessage, liveConditionKind, liveConditionIrritants, setBreakpoint, setTrace,
};
g.Scheme = Scheme;
if (typeof module !== 'undefined') module.exports = Scheme;
}
schemeModule(globalThis);
/* The module is a function so a worker can be built from its source (pool.js). */
globalThis.schemeSource = '(' + schemeModule.toString() + ')(self);';
})();
