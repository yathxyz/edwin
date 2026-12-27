/// <reference path="./window-state.d.ts" />
/// <reference path="./view-stream.d.ts" />
/// <reference path="./worktree.d.ts" />
/// <reference path="./vc-policy.d.ts" />
/// <reference path="./worktree-apply.d.ts" />
/// <reference path="./vc-write.d.ts" />
/// <reference path="./worktree-history.d.ts" />
/// <reference path="./fuzzy.d.ts" />
/// <reference path="./jobs.d.ts" />
/// <reference path="./job-activity.d.ts" />
/// <reference path="./motion.d.ts" />
/// <reference path="./file-codec.d.ts" />
/// <reference path="./side-diff.d.ts" />
/// <reference path="./ai-backends.d.ts" />
/// <reference path="./babel-core.d.ts" />
/// <reference path="./lifecycle-remote.d.ts" />

/* Edwin's shared types: the model the core files (src/*.ts) and desktop Edwin (native/js/*.ts)
   hand each other, and the globals one file sets and the next reads.

   An ambient script (no import or export): every name here is global to both tsconfigs. The files are classic
   scripts, each wrapped in its own IIFE, so the globals below are the only names they share; a type a single
   file needs belongs inside that file's IIFE.

   Sections:
     platform     what bare V8 lacks (native/js/prelude.ts makes it there), module, a DOM stand-in
     Scheme       the value model (scheme.ts), the Scheme object, L (runtime.ts)
     Rope         the buffer text (text.ts)
     editor       buffers, markers, windows, frames, keymaps, the minibuffer, E, the hooks, Ed (editor-core.ts
                  and the files that add to it)
     host         EdHost: the browser, Node and native hosts in one shape
     OT           EdOT (ot.ts)
     pool         EdPool and the worker realm (pool.ts)
     display      the model frame's backend and model (display.ts), Ed.display
     modules      EvilCore, EvilEx, Complete, Yas and the rest
     native       __n, __native, EdTerm, EdGui, EdNativeHost
     globals      the declare var list

   Names are prefixed (Scheme*, Ed*, Rope*) so they shadow nothing: inside the IIFEs the files keep their own
   classes (Buffer, Window, Pair...), and DOM has Window and TS has Record. Extension fields other files put on
   a buffer or on E are optional here. */

/* ---------- platform ---------- */

/* desktop Edwin's V8 has no DOM and no Node: native/js/prelude.ts defines these on globalThis. They are
   written to match lib.dom's declarations, so the core's tsconfig (lib dom) merges them unchanged. */
interface Console {
  log(...data: any[]): void; // any: console takes anything, as lib.dom's does
  info(...data: any[]): void; // any: as log
  warn(...data: any[]): void; // any: as log
  error(...data: any[]): void; // any: as log
  debug(...data: any[]): void; // any: as log
  trace(...data: any[]): void; // any: as log
}
declare var console: Console;
declare function setTimeout(handler: (...args: any[]) => void, timeout?: number, ...args: any[]): number; // any: the arguments go to the handler untouched
declare function clearTimeout(id: number | undefined): void;
declare function setInterval(handler: (...args: any[]) => void, timeout?: number, ...args: any[]): number; // any: as setTimeout
declare function clearInterval(id: number | undefined): void;
declare function queueMicrotask(callback: () => void): void;
interface Performance {
  now(): number;
  readonly timeOrigin: number;
}
declare var performance: Performance;
interface TextEncoder {
  readonly encoding: string;
  encode(input?: string): Uint8Array;
}
declare var TextEncoder: {
  prototype: TextEncoder;
  new(): TextEncoder;
};
interface Crypto {
  getRandomValues<T extends ArrayBufferView | null>(array: T): T;
  randomUUID(): string;
}
declare var crypto: Crypto;

/* CommonJS: ot.ts, scheme.ts, gui.ts and term.ts also export themselves when Node requires them. */
declare var module: { exports: unknown } | undefined;

/* A page element. lib.dom fills it in for the core; native has no DOM, and a model frame holds none. */
interface HTMLElement {}

/* ---------- Scheme: values (scheme.ts) ----------
   A Scheme value is a JS value:
     numbers        number (flonum or fixnum) or bigint (exact integers past 2^53)
     booleans       true, false (#f is the only false value)
     strings        JS strings (immutable)
     vectors        JS arrays
     hash tables    Map (WeakTable for weak keys; EqualTable for structural keys)
     regexps        RegExp
     procedures     JS functions taking the argument array (SchemeProcedure)
     undefined      an absent optional argument; a variable that is unbound
   and objects of the classes below. Editor objects (buffers, markers, windows, frames, keymaps, futures) are
   values too: they print with __print(). */

/* A symbol, interned by Scheme.intern: compare with ===. */
interface SchemeSym {
  name: string;
  toString(): string;
}
/* An identifier renamed by a hygienic macro: SYM as seen from SCOPE. */
interface SchemeAlias {
  sym: SchemeSym | SchemeAlias;
  scope: SchemeScope | null;
  id: number;
  name: string;
}
interface SchemePair {
  car: SchemeValue;
  cdr: SchemeValue;
}
/* A character, interned by Scheme.mkchar: compare with ===. */
interface SchemeChar {
  code: number;
}
/* The singletons NIL (the empty list), UNSPEC and EOF: compare with ===. */
interface SchemeNil { toString(): string }
interface SchemeUnspecified { toString(): string }
interface SchemeEof { toString(): string }
/* (values a b ...), when it is not one value. */
interface SchemeValues {
  vals: SchemeValue[];
}
/* A parameter object (make-parameter); callable as a procedure through L.toFn. */
interface SchemeParam {
  value: SchemeValue;
  converter: SchemeValue | null;
  name: string | null;
}
interface SchemeRecordType {
  name: string;
  fieldNames: string[];
  printer: SchemeValue | null;
  src?: SchemeValue;
}
interface SchemeRecord {
  type: SchemeRecordType;
  fields: SchemeValue[];
}
/* A global variable's cell (Scheme.globals). L.magic replaces value with an accessor. */
interface SchemeBox {
  name: string;
  value: SchemeValue;
}
/* (the-environment) and system-global-environment (scope and frame null). */
interface SchemeEnvironment {
  scope: SchemeScope | null;
  frame: SchemeValue[] | null;
}
/* A port: string ports collect chunks or read text; an output port with a sink writes through it. */
interface SchemePort {
  name: string | null;
  input: boolean;
  output: boolean;
  open: boolean;
  sink: ((s: string) => void) | null;
  chunks: string[] | null;
  text: string;
  pos: number;
  file?: string | null;
  /* the last character written, as a code */
  last?: number;
  put(s: string): void;
  string(): string;
}
/* A restart (with-restart, restart-case). js: established from JS (fn takes spread arguments). */
interface SchemeRestart {
  name: SchemeSym | false;
  report: SchemeValue | ((r: SchemeRestart) => string);
  interactive: SchemeValue | ((r: SchemeRestart) => SchemeValue[]);
  fn: SchemeValue | ((...args: SchemeValue[]) => SchemeValue);
  tag: object;
  js: boolean;
}
/* A condition type: kinds of SchemeError form a tree under 'error'. */
interface SchemeConditionType {
  name: string;
  parent: SchemeConditionType | null;
  reporter: SchemeValue | null;
  isa(name: string): boolean;
}
/* A Scheme condition: kind names its condition type ('error', 'wrong-type-argument', 'quit'...). The
   evaluator adds the handler and stack fields as it passes through. */
interface SchemeError extends Error {
  kind: string;
  irritants: SchemeValue[];
  payload?: SchemeValue;
  signalled?: boolean;
  shadow?: SchemeStackSnapshot;
  debugged?: boolean;
}
/* (raise obj): a non-condition raised object. */
interface SchemeRaise extends Error {
  obj: SchemeValue;
  continuable: boolean;
  signalled?: boolean;
  shadow?: SchemeStackSnapshot;
  debugged?: boolean;
}
/* A continuation escape (call/cc, dynamic-wind): thrown to TAG, carrying VALS. */
interface SchemeEscape {
  tag: object;
  vals: SchemeValue[];
}
/* What a procedure in tail position returns instead of calling F: callProc runs it. */
interface SchemeTailCall {
  f: SchemeValue;
  args: SchemeValue[];
  loc?: SchemeSrcLoc | null;
}
/* A restart invocation unwinding to its establishing point. */
interface SchemeUnwind {
  tag: object;
  /* the restart, or the condition a guard unwinds with */
  a: SchemeValue;
  b: SchemeValue[];
}
/* Where a form was read: the file, its text and the line starts. */
interface SchemeSrcInfo {
  file: string | null;
  text: string;
  starts?: number[] | null;
  readonly binding?: SchemeSourceBinding;
}
interface SchemeSrcLoc {
  info: SchemeSrcInfo;
  off: number;
  readonly file: string | null;
  readonly line: number;
  readonly col: number;
  /* [line, column] */
  where(): [number, number];
  plain(): SchemePlainLoc;
}
interface SchemePlainLoc {
  file: string | null;
  line: number;
  col: number;
  binding?: SchemeSourceBinding;
}
/* One frame of a backtrace (Scheme.backtrace, Scheme.conditionBacktrace). */
interface SchemeFrame {
  /* what was applied: any value can be */
  proc: SchemeValue;
  frame: SchemeValue[] | null;
  loc: SchemePlainLoc | null;
  scope?: SchemeScope | null;
}
/* The shadow stack as captured on a condition: raw holds [proc, loc, frame] triples. */
interface SchemeStackSnapshot {
  raw: unknown[];
  proc?: SchemeValue;
  site?: SchemeSrcLoc | null;
}
/* A Map whose object keys are held weakly (make-weak-hash-table). */
interface SchemeWeakTable extends Map<SchemeValue, SchemeValue> {}
/* A compile-time scope: names to frame slots, macros, the parent scope. */
interface SchemeScope {
  parent: SchemeScope | null;
  /* the names bound before in the same frame, by the same let* */
  before: SchemeScope | null;
  /* keys are identifiers (symbols and aliases) */
  names: Map<SchemeValue, number>;
  macros: Map<SchemeValue, SchemeMacro> | null;
  size: number;
  add(id: SchemeValue): number;
}
/* A macro: syntax-rules (literals, rules) or a procedural transformer. */
type SchemeMacro =
  | { kind: 'rules'; marker?: SchemeSym | SchemeAlias; literals: Set<SchemeValue>; rules: [pattern: SchemeValue, template: SchemeValue, repeats?: Map<SchemeValue, (SchemeSym | SchemeAlias)[]>][]; scope: SchemeScope | null; lazy?: undefined; src?: SchemeValue; loc?: SchemePlainLoc }
  /* LAZY: the compiled transformer expression, evaluated into PROC on first use */
  | { kind: 'proc'; proc: SchemeValue; lazy?: (env: SchemeValue[] | null) => SchemeValue; src?: SchemeValue; loc?: SchemePlainLoc };
/* An object the editor gives Scheme: prints itself, names its type for the predicates. */
interface SchemeForeign {
  __print(): string;
  readonly __type?: string;
}

/* A procedure: primitives (def, D, CMD) and closures alike are JS functions taking the argument array. A
   result may be a tail call (closures), or a promise (async commands; the command loop awaits it). The
   properties are set by def and the evaluator, and by runtime.ts and editor-prims.ts for commands. */
interface SchemeProcedure {
  (args: SchemeValue[]): SchemeValue | SchemeTailCall | Promise<SchemeValue | void>;
  /* its name, for printing and backtraces */
  procName?: string | null;
  /* the docstring */
  doc?: string | null;
  /* the argument list as documented: "A &optional B"; a closure's is its parameter list */
  params?: string;
  /* fixed argument count, and whether more are taken */
  arity?: number;
  optional?: number;
  rest?: boolean;
  /* The canonical library path for a dynamically loaded primitive. */
  nativeModule?: string;
  /* the closure's source, compile scope, captured frame and definition site */
  src?: SchemeValue;
  scope?: SchemeScope | null;
  env?: SchemeValue[] | null;
  loc?: SchemeSrcLoc | null;
  /* the interactive spec: a string of codes, or a function (async) giving the arguments; commands only */
  interactive?: string | SchemeValue | ((...args: unknown[]) => unknown);
  /* for an interactive function spec: it is JS, called with no arguments (runtime.ts CMD) */
  jsSpec?: boolean;
  /* (:where 'server): the command runs in edwind */
  where?: string;
  /* the server image's definer of a primitive, file:line (R4.48) */
  defAt?: string | null;
  /* symbol properties (put, get) */
  props?: Map<SchemeValue, SchemeValue>;
  /* a record type's constructor, predicate or accessor */
  recordType?: SchemeRecordType;
  /* generator mode: the closure's generator body and generator primitive */
  gbody?: unknown;
  gen?: (args: SchemeValue[]) => Generator<unknown, SchemeValue, unknown>;
  /* The generator passes control into more Scheme, rather than opting a caller into blocking I/O. */
  slicesCalls?: boolean;
  /* direct-mode compiled node */
  d?: unknown;
  /* a promise (delay, make-promise) */
  isPromise?: boolean;
  /* advice wrapped around a global function (editor-prims.ts) */
  advised?: unknown;
}

type SchemeValue =
  | number | bigint | boolean | string | null | undefined
  | SchemeSym | SchemeAlias | SchemePair | SchemeChar | SchemeNil | SchemeUnspecified | SchemeEof | SchemeValues
  | SchemeValue[] | SchemeProcedure | SchemeParam | SchemeRecord | SchemeRecordType | SchemeEnvironment | SchemePort
  | SchemeRestart | SchemeConditionType | SchemeError | SchemeRaise | SchemeFrame
  | Map<SchemeValue, SchemeValue> | RegExp | Error | SchemeForeign
  | EdBuffer | EdMarker | EdWindow | EdFrame | EdKeymap;

/* A constructor as the Scheme object exports it: instanceof narrows to T. */
interface SchemeClass<T, A extends unknown[] = any[]> { // any: the default stands for any constructor arguments
  new(...args: A): T;
  prototype: T;
}

/* ---------- Scheme: the Scheme object (scheme.ts) ---------- */

/* Scheme.hooks: what the embedder plugs in. */
interface SchemeHooks {
  /* true for the condition C-g raises (runtime.ts) */
  isQuit?: ((e: unknown) => boolean) | null;
  /* where console output and error output go */
  output?: ((s: string) => void) | null;
  errorOutput?: ((s: string) => void) | null;
  /* load and require read through it (editor-prims.ts, markdown.ts) */
  readFile?: ((path: string) => string | null | undefined | false) | null;
  modules?: EdHostModules | null;
  /* the arguments of an interactive restart (the debugger asks) */
  restartArgs?: ((r: SchemeRestart) => SchemeValue[] | null) | null;
  /* generator mode: a thread switch, and the debugger's step */
  threadSwitch?: ((from: SchemeThreadState, to: SchemeThreadState) => void) | null;
  debugG?: unknown;
  /* the worker realm: the mirror of a buffer by its handle (pool.ts) */
  buffer?: (h: { id: string | number; name?: string; ver?: number }) => unknown;
}
/* Generator mode: one Scheme thread's evaluator state. */
interface SchemeThreadState {
  name: string | null;
  data: unknown;
  canSuspend: boolean;
  liveEvaluation?: boolean;
  deadlineAt?: number;
}
/* Generator mode: a value a generator yields to wait for PROMISE. */
interface SchemeBlock {
  promise: Promise<unknown>;
  what: string | null;
}
interface SchemeSuspend {
  condition: SchemeValue;
  continuable: boolean;
}
/* reader(src, opts): forms one at a time. */
interface SchemeReader {
  form(): SchemeValue;
  readonly done: boolean;
  readonly pos: number;
}
type SchemeGen<T = SchemeValue> = Generator<unknown, T, unknown>;
type SchemeNumber = number | bigint;
/* A restart spec for withRestarts from JS. */
interface SchemeRestartSpec {
  name: string | SchemeSym | false;
  report?: string | ((r: SchemeRestart) => string);
  interactive?: (r: SchemeRestart) => SchemeValue[];
  fn: (...args: SchemeValue[]) => SchemeValue;
}

interface SchemeApi {
  /* classes */
  Sym: SchemeClass<SchemeSym, [name: string]>;
  Alias: SchemeClass<SchemeAlias>;
  Pair: SchemeClass<SchemePair, [car: SchemeValue, cdr: SchemeValue]>;
  Char: SchemeClass<SchemeChar, [code: number]>;
  Nil: SchemeClass<SchemeNil, []>;
  Param: SchemeClass<SchemeParam, [value: SchemeValue, converter?: SchemeValue | null, name?: string | null]>;
  Record: SchemeClass<SchemeRecord>;
  RecordType: SchemeClass<SchemeRecordType>;
  Values: SchemeClass<SchemeValues, [vals: SchemeValue[]]>;
  Box: SchemeClass<SchemeBox, [name: string, value: SchemeValue]>;
  SchemeError: SchemeClass<SchemeError, [kind: string, message: string, irritants?: SchemeValue]>;
  Raise: SchemeClass<SchemeRaise>;
  Escape: SchemeClass<SchemeEscape, [tag: object, vals: SchemeValue[]]>;
  TailCall: SchemeClass<SchemeTailCall>;
  Unspecified: SchemeClass<SchemeUnspecified, []>;
  /* the singletons */
  NIL: SchemeNil;
  UNSPEC: SchemeUnspecified;
  EOF: SchemeEof;
  /* symbols, characters, lists */
  intern(name: string): SchemeSym;
  gensym(base?: string): SchemeSym;
  mkchar(code: number): SchemeChar;
  isKeyword(x: SchemeValue): boolean;
  cons(a: SchemeValue, b: SchemeValue): SchemePair;
  list(...xs: SchemeValue[]): SchemePair | SchemeNil;
  listOf(arr: readonly SchemeValue[], tail?: SchemeValue): SchemeValue;
  arr(x: SchemeValue): SchemeValue[];
  isList(x: SchemeValue): boolean;
  car(x: SchemeValue): SchemeValue;
  cdr(x: SchemeValue): SchemeValue;
  /* not #f */
  truthy(x: SchemeValue): boolean;
  /* reader and printer */
  read(src: string): SchemeValue;
  readAll(src: string, file?: string | null): SchemeValue[];
  reader(src: string, opts?: string | { file?: string | null } | null): SchemeReader;
  write(x: SchemeValue, display?: boolean): string;
  writePreview(x: SchemeValue, limit?: number): string;
  display(x: SchemeValue): string;
  writeString(s: string): string;
  eqv(a: SchemeValue, b: SchemeValue): boolean;
  equal(a: SchemeValue, b: SchemeValue): boolean;
  /* globals and macros */
  globals: Map<string, SchemeBox>;
  macros: Map<string, SchemeMacro>;
  gbox(name: string): SchemeBox;
  gref(name: string): SchemeValue;
  gset(name: string, v: SchemeValue): SchemeValue;
  gdef(name: string, v: SchemeValue): SchemeValue;
  isBound(name: string): boolean;
  gdoc: Map<string, string>;
  /* procedures */
  callProc(f: SchemeValue, args: SchemeValue[]): SchemeValue;
  def<F extends SchemeProcedure>(name: string, fn: F, opts?: { args?: string; doc?: string; interactive?: SchemeProcedure['interactive'] }): F;
  D<F extends SchemeProcedure>(name: string, args: string, doc: string, fn: F): F;
  named<F extends SchemeProcedure>(f: F, name: string): F;
  arity<F extends SchemeProcedure>(f: F, n: number, rest?: boolean): F;
  /* evaluation */
  comp(x: SchemeValue, scope: SchemeScope | null, tail: boolean): (env: SchemeValue[] | null) => SchemeValue;
  evalForm(form: SchemeValue): SchemeValue;
  evalString(src: string, file?: string | null): SchemeValue;
  evalIn(form: SchemeValue, env?: SchemeEnvironment | null): SchemeValue;
  loadFile(path: string, env?: SchemeEnvironment | null): SchemeValue;
  readFileText(path: string): string;
  /* the provided features (symbols) */
  features: SchemeValue[];
  /* errors */
  errorMessage(e: unknown): string;
  fmt(f: string, args: SchemeValue[]): string;
  hooks: SchemeHooks;
  strip(x: SchemeValue): SchemeValue;
  typeErr(expected: string, got: SchemeValue, who?: string): SchemeError;
  err(msg: string, ...irritants: SchemeValue[]): SchemeError;
  /* argument checks: X as the type, else a wrong-type-argument error naming WHO */
  num(x: SchemeValue, who?: string): number;
  int(x: SchemeValue, who?: string): number;
  str(x: SchemeValue, who?: string): string;
  sym(x: SchemeValue, who?: string): SchemeSym;
  chr(x: SchemeValue, who?: string): SchemeChar;
  vec(x: SchemeValue, who?: string): SchemeValue[];
  proc(x: SchemeValue, who?: string): SchemeProcedure | SchemeParam;
  opt<T>(x: SchemeValue, d: T): SchemeValue | T;
  watchdog: { limitMs: number; reset(): void };
  /* compile-time scopes */
  lookup(scope: SchemeScope | null, id: SchemeValue): { macro: SchemeMacro; at: SchemeScope } | { macro?: undefined; depth: number; index: number; at: SchemeScope } | null;
  Scope: SchemeClass<SchemeScope>;
  baseName(id: SchemeValue): SchemeValue;
  scanClosure(form: SchemeValue, scope: SchemeScope | null): { scopes: Set<SchemeScope>; refs: unknown; macros: unknown };
  /* numbers */
  numx(x: SchemeValue, who?: string): SchemeNumber;
  isNumber(x: SchemeValue): x is SchemeNumber;
  isExactInt(x: SchemeValue): boolean;
  add(a: SchemeNumber, b: SchemeNumber, who?: string): SchemeNumber;
  sub(a: SchemeNumber, b: SchemeNumber, who?: string): SchemeNumber;
  mul(a: SchemeNumber, b: SchemeNumber, who?: string): SchemeNumber;
  div(a: SchemeNumber, b: SchemeNumber): SchemeNumber;
  quotient(a: SchemeNumber, b: SchemeNumber, who?: string): SchemeNumber;
  remainder(a: SchemeNumber, b: SchemeNumber, who?: string): SchemeNumber;
  modulo(a: SchemeNumber, b: SchemeNumber, who?: string): SchemeNumber;
  expt(b: SchemeNumber, e: SchemeNumber): SchemeNumber;
  exact(x: SchemeNumber): SchemeNumber;
  inexact(x: SchemeValue): number;
  parseNumber(t: string): SchemeNumber | false;
  /* ports */
  Port: SchemeClass<SchemePort>;
  makeOutputPort(fn: (s: string) => void, name?: string): SchemePort;
  makeStringOutputPort(): SchemePort;
  makeStringInputPort(text: string, name?: string): SchemePort;
  consolePort: SchemePort;
  currentOutputPort: SchemeParam;
  currentErrorPort: SchemeParam;
  currentInputPort: SchemeParam;
  withOutputTo<T>(port: SchemePort, thunk: () => T): T;
  /* environments, sources, tables */
  Environment: SchemeClass<SchemeEnvironment>;
  globalEnvironment: SchemeEnvironment;
  sourceLocation(x: SchemeValue | SchemeSrcLoc): SchemePlainLoc | null;
  SrcLoc: SchemeClass<SchemeSrcLoc>;
  WeakTable: SchemeClass<SchemeWeakTable, []>;
  EqualTable: SchemeClass<Map<SchemeValue, SchemeValue>, []>;
  objectHash(x: SchemeValue): number | false;
  /* conditions */
  ConditionType: SchemeClass<SchemeConditionType>;
  conditionType(kind: string): SchemeConditionType;
  defineConditionType(name: string, parent: string | SchemeConditionType | null, reporter?: SchemeValue): SchemeConditionType;
  conditionIs(e: unknown, kind: string | SchemeSym): boolean;
  isErrorCondition(e: unknown): boolean;
  conditionReportString(e: unknown): string;
  signal(obj: SchemeValue, continuable?: boolean): SchemeValue;
  withHandler<T>(h: SchemeValue | ((c: SchemeValue) => SchemeValue), thunk: () => T): T;
  /* a handler's answer for "not mine": the next handler is tried */
  DECLINE: object;
  /* restarts */
  Restart: SchemeClass<SchemeRestart>;
  /* the thunk's value, or the value of the restart invoked */
  withRestarts(specs: (SchemeRestart | SchemeRestartSpec)[], thunk: () => SchemeValue): SchemeValue;
  computeRestarts(): SchemeRestart[];
  findRestart(x: SchemeValue): SchemeRestart | null;
  invokeRestart(x: SchemeValue, args?: SchemeValue[]): never;
  restartArgs(r: SchemeRestart): SchemeValue[];
  restartReport(r: SchemeRestart): string;
  Unwind: SchemeClass<SchemeUnwind>;
  /* the stack */
  backtrace(): SchemeFrame[];
  conditionBacktrace(e: unknown): SchemeFrame[] | null;
  resetStack(): void;
  stackDepth(): number;
  setMaxDepth(n: number): void;
  readonly maxDepth: number;
  shadowStack: boolean;
  /* generator mode (R4.38): the G variants are generators driven by driveSync or the scheduler */
  setMode(mode: 'gen' | 'direct'): void;
  readonly mode: 'gen' | 'direct';
  Block: SchemeClass<SchemeBlock>;
  Suspend: SchemeClass<SchemeSuspend>;
  PREEMPT: object;
  applyG(f: SchemeValue, args: SchemeValue[], loc?: SchemeSrcLoc | null): SchemeGen;
  evalFormG(form: SchemeValue): SchemeGen;
  evalInG(form: SchemeValue, env?: SchemeEnvironment | null): SchemeGen;
  loadFileG(path: string, env?: SchemeEnvironment | null): SchemeGen;
  signalG(obj: SchemeValue, continuable?: boolean): SchemeGen;
  establishG(rs: SchemeRestart[], tag: object, run: () => SchemeGen): SchemeGen;
  withRestartsG(specs: (SchemeRestart | SchemeRestartSpec)[], run: () => SchemeGen): SchemeGen;
  unwoundG(e: unknown, s: number): SchemeGen<never>;
  driveSync<T>(it: Generator<unknown, T, unknown>): T;
  /* A synchronous host callback cannot suspend even on a cooperative outer thread. */
  canSuspendHere(): boolean;
  ThreadState: SchemeClass<SchemeThreadState>;
  /* the state that was running */
  switchTo(ts: SchemeThreadState): SchemeThreadState;
  readonly threadState: SchemeThreadState | null;
  bindDyn(p: SchemeParam, v: SchemeValue): () => void;
  withDynG(p: SchemeParam, v: SchemeValue, run: () => SchemeGen): SchemeGen;
  isPrimitive(v: SchemeValue): boolean;
  tick(): void;
}

/* ---------- Scheme: L, the editor's bridge (runtime.ts) ---------- */

/* A command designator: a symbol naming a command, or the procedure. */
type EdCommand = SchemeSym | SchemeProcedure;

interface LispApi {
  S: SchemeApi;
  Sym: SchemeApi['Sym'];
  Pair: SchemeApi['Pair'];
  Char: SchemeApi['Char'];
  SchemeError: SchemeApi['SchemeError'];
  NIL: SchemeNil;
  UNSPEC: SchemeUnspecified;
  intern(name: string): SchemeSym;
  listOf(arr: readonly SchemeValue[], tail?: SchemeValue): SchemeValue;
  /* a proper list's elements; #f and undefined as the empty list */
  arr(x: SchemeValue): SchemeValue[];
  callProc(f: SchemeValue, args: SchemeValue[]): SchemeValue;
  write(x: SchemeValue, display?: boolean): string;
  display(x: SchemeValue): string;
  /* write (READABLY) or display */
  pr(x: SchemeValue, readably?: boolean): string;
  /* raise a condition of KIND; 'error' and 'user-error' join DATA into the message */
  signal(kind: string, ...data: SchemeValue[]): never;
  /* C-g: QUIET suppresses the echo */
  quit(quiet?: boolean): never;
  isQuit(e: unknown): boolean;
  isQuietQuit(e: unknown): boolean;
  QUIET: SchemeSym;
  /* not #f and not undefined */
  truthy(x: SchemeValue): boolean;
  /* #f or undefined: an argument left out */
  absent(x: SchemeValue): x is false | undefined;
  /* global variables by name */
  get(name: string): SchemeValue;
  set<T extends SchemeValue>(name: string, v: T): T;
  magic(name: string, getter: () => SchemeValue, setter?: ((v: SchemeValue) => void) | null, doc?: string, initial?: SchemeValue): (value: SchemeValue) => void;
  defvar(name: string, value: SchemeValue, doc?: string): void;
  /* command designators: the procedure a symbol names, or the procedure. A parameter object comes back as
     it is: typed as the procedure its callers use it as. */
  toFn(x: SchemeValue): SchemeProcedure;
  fnOrNull(x: SchemeValue): SchemeProcedure | null;
  cmdSym(x: SchemeValue): SchemeSym;
  cmdName(x: SchemeValue): string;
  isCommand(x: SchemeValue): boolean;
  /* symbol properties of a command (#f when unset) */
  prop(x: SchemeValue, name: string): SchemeValue;
  put<T extends SchemeValue>(x: SchemeValue, name: string, v: T): T;
  call(name: string, args?: SchemeValue[]): SchemeValue;
  apply(f: SchemeValue, args?: SchemeValue[]): SchemeValue;
  /* the step budget and watchdog, reset before each command */
  resetOps(): void;
  /* hooks: a variable holding a procedure or a list of them */
  runHook(name: string, ...args: SchemeValue[]): void;
  hookFns(name: string): SchemeValue[];
  liveCallback(f: SchemeValue): SchemeValue;
  /* how a buffer-local hook's #t finds the default value (editor-core replaces defaultValue) */
  hooking: { defaultValue: (name: string) => SchemeValue; invoke(f: SchemeValue, args?: SchemeValue[]): SchemeValue };
  addHook(name: string, f: SchemeValue, append?: boolean): void;
  removeHook(name: string, f: SchemeValue): void;
  /* characters from Chars, code points or one-character strings */
  chr(c: SchemeValue): string | null;
  code(c: SchemeValue): number | null | undefined;
  mkchar(s: string | number): SchemeChar;
  /* completion candidates */
  commandNames(): string[];
  functionNames(): string[];
  variableNames(): string[];
  /* definers: D a procedure, CMD a command (SPEC: interactive codes, or an async function giving the arguments) */
  D<F extends Function>(name: string, args: string, doc: string, fn: F): F;
  CMD<F extends Function>(name: string, spec: string | ((...args: unknown[]) => unknown), args: string, doc: string, fn: F): F;
  alias(a: string, b: string): void;
  evalText(text: string): SchemeValue;
  read(src: string): SchemeValue;
  readAll(src: string, file?: string | null): SchemeValue[];
  ev(form: SchemeValue): SchemeValue;
  errorMessage(e: unknown): string;
  Escape: SchemeApi['Escape'];
  isList(x: SchemeValue): boolean;
  car(x: SchemeValue): SchemeValue;
  cdr(x: SchemeValue): SchemeValue;
  cons(a: SchemeValue, b: SchemeValue): SchemePair;
  list(...xs: SchemeValue[]): SchemePair | SchemeNil;
  equal(a: SchemeValue, b: SchemeValue): boolean;
}

/* ---------- Rope: the buffer text (text.ts) ----------
   A string-like rope of chunks with a newline index. Positions are UTF-16 code units; lines count from 1. */
interface Rope {
  /* the chunks, the newlines in each, and their prefix sums */
  ch: string[];
  nl: number[];
  off: Int32Array;
  nlo: Int32Array;
  len: number;
  /* the first chunk whose prefix sums are stale, or -1 */
  dirty: number;
  /* the whole text when known (built by toString, kept until the next edit) */
  flat: string | null;
  ci: number;
  reset(s: string): void;
  fork(): Rope;
  stage(start: number, end: number): EdRopeWindow;
  readonly length: number;
  fix(): void;
  /* the chunk holding P */
  find(p: number): number;
  toString(): string;
  valueOf(): string;
  charCodeAt(p: number): number;
  charAt(p: number): string;
  at(p: number): string | undefined;
  codePointAt(p: number): number | undefined;
  slice(a?: number, b?: number): string;
  substring(a: number, b?: number): string;
  indexOf(needle: string, from?: number): number;
  lastIndexOf(needle: string, from?: number): number;
  /* the number of newlines */
  newlines(): number;
  /* The line holding P, and the start of line N. Universal counts CR, LF and CRLF;
     ordinary editor line numbers count LF only. */
  lineOf(p: number, universal?: boolean): number;
  lineStart(n: number, universal?: boolean): number;
  spliceCheckpoint(pos: number, del: number): () => void;
  /* replace DEL units at POS by INS; gives back the removed text */
  splice(pos: number, del: number, ins: string): string;
  append(s: string): void;
}
type EdTextReader = Pick<Rope, 'length' | 'toString' | 'valueOf' | 'charCodeAt' | 'charAt' | 'at' |
  'codePointAt' | 'slice' | 'substring' | 'indexOf' | 'lastIndexOf' | 'newlines' | 'lineOf' | 'lineStart'> &
  { readonly flat: null };

/* Ordered, read-only UTF-16 slices of ordinary live buffers and synthetic text. */
type EdExcerptPiece = string | { source: EdBuffer; start: number; end: number };
type EdExcerptListEdit = [pos: number, delLength: number, insLength: number, occurrence: number, retired?: true];
type EdListOccurrence = { source: EdBuffer; id: number; start: number; end: number; base: number; lo: number; hi: number };
interface EdTangleList {
  readonly generation: number;
  byteFormat(): EdFileFormat;
  origin(p: number): { source: EdBuffer; pos: number } | null;
  validate(occ: EdListOccurrence, draft: EdRopeWindow, ops: EdAppliedOp[]): void;
}
interface EdExcerptList extends EdTextReader {
  readonly modified: boolean;
  readonly tangle?: EdTangleList;
  location(p: number, side?: 'left' | 'right'): { source: EdBuffer; pos: number; id: number } | null;
  occurrence(id: number): EdListOccurrence | null;
  anchors(id: number): readonly [EdMarker, EdMarker];
  occurrenceAt(p: number, side?: 'left' | 'right', emptyId?: number): EdListOccurrence | null;
  emptyOccurrenceAt(p: number, side?: 'left' | 'right'): EdListOccurrence | null;
  sources(): readonly EdBuffer[];
  draftReader(occ: EdListOccurrence, body: Rope): EdTextReader;
  positions(source: EdBuffer, p: number): number[];
  spans(from: number, to: number, visit: (source: EdBuffer | null, sourceStart: number, viewStart: number, length: number) => void): void;
  dispose(): void;
}
declare var EdExcerptLists: {
  readonly limits: { readonly occurrences: number; readonly pieces: number; readonly literalUnits: number };
  /* Endpoint visits on owner updates, and work requested from the viewport reader; resettable for measurements. */
  readonly stats: { anchorVisits: number; visibleUnits: number; spanVisits: number };
  create(pieces: readonly EdExcerptPiece[], changed: (edits: readonly EdExcerptListEdit[]) => void): EdExcerptList;
  createTangle(note: EdBuffer, base: string, target: string, changed: (edits: readonly EdExcerptListEdit[]) => void,
    mapToken: (pos: number, width: number, ops: EdAppliedOp[]) => number | null): EdExcerptList;
  has(source: EdBuffer): boolean;
  pending(source: EdBuffer): void;
  authorize(ops: EdAppliedOp[], id: number): void;
  changed(source: EdBuffer, ops: EdAppliedOp[] | null): void;
  release(source: EdBuffer, merged?: boolean): void;
};
interface EdRopeWindow extends EdPhysicalText {
  readonly local: Rope;
  readonly offset: number;
  at(p: number): string | undefined;
  codePointAt(p: number): number | undefined;
  lineOf(p: number): number;
  lineStart(n: number): number;
  splice(pos: number, del: number, ins: string): string;
}
interface EdTextViewRange {
  rope: Rope | EdRopeWindow;
  start: number;
  end: number;
  projection?: EdTextViewMap;
  materialized?: { text: string; changes: EdChangedSpan[] };
  firstLine?: number;
  lastLine?: number;
}
interface EdTextViewLine {
  start: number; // physical line start relative to the body start
  source: number; // first represented physical unit, relative to the body start
  logical: number; // corresponding position in the view
}
interface EdTextViewMap {
  length: number;
  count: number;
  at(i: number): EdTextViewLine;
  lineAt(p: number, key?: 'logical' | 'start'): number;
}
type EdLineHunk = [a0: number, a1: number, b0: number, b1: number];
interface RopeConstructor {
  new(s?: string): Rope;
  prototype: Rope;
  from(s: string): Rope;
  view(read: () => EdTextViewRange | null): EdTextReader;
  /* how many times a rope was flattened (a test counter) */
  flattens: number;
  /* the ops that turn A into B changing only the differing lines, in sequential coordinates; one span past
     LIMIT units of work */
  diffLines(a: string, b: string, limit?: number): [pos: number, del: number, ins: string][];
  /* the lines of B that differ from A, as [first, end) ranges of B's lines from 0; a deletion changes none */
  changedLines(a: string, b: string, limit?: number): [first: number, end: number][];
  /* changed runs in two arrays of row identities, in ascending order, or null past the work limit */
  lineHunks(a: string[], b: string[], limit?: number): EdLineHunk[] | null;
}

/* ---------- editor: buffers and markers (editor-core.ts) ---------- */

/* A string or the rope: the text helpers (bol, eol, lineNo...) take either. */
type EdText = string | Rope;
type EdPhysicalText = Pick<Rope, 'length' | 'charCodeAt' | 'slice' | 'indexOf' | 'lastIndexOf'>;
/* Dirty interval in the final text and its extent before the sequential splices. */
interface EdChangedSpan { start: number; end: number; oldStart: number; oldEnd: number }

/* One change in the edit log: version V, at POS, DEL removed, INS inserted, the length after, the origin. */
interface EdLogEntry {
  v: number;
  pos: number;
  del: string;
  ins: string;
  len: number;
  o: unknown;
}
/* Command boundary used to group edits. */
interface EdSnap {
  ver: number;
  pt: number;
  mark: number | null;
  modified: boolean;
  checkedWorkspace?: boolean;
  [field: string]: unknown;
}
/* An edit for applyOps: N units (or the text itself) removed at POS, INS inserted. */
type EdEditOp = [pos: number, del: number | string, ins: string];
/* An edit applied: the removed text itself. */
type EdAppliedOp = [pos: number, del: string, ins: string];
/* Captured only on an acknowledged replica. History is an exact source group,
   not an inverse transformed across peer edits to preserve a projection. */
interface EdGuardHistory { ops: EdAppliedOp[]; g: string | number }
type EdGuardDelivery = (group: string) => boolean;

interface EdBufferEditTarget extends EdBufferEditPin, SchemeForeign {
  live(): boolean;
}
interface EdBufferEditPin {
  readonly buffer: EdBuffer;
  readonly version: number;
  readonly normalizeNewlines?: boolean;
  validate(staged?: boolean): void;
}

interface EdMarker extends SchemeForeign {
  buffer: EdBuffer | null;
  pos: number | null;
  type: 'before' | 'after';
  dead?: boolean;
  set(buffer: EdBuffer | null, pos: number | null): EdMarker;
  release(): void;
}
/* A plain position in buffer.markers (temps): moved as a before marker. */
interface EdTempMarker {
  pos: number;
  dead?: boolean;
}

/* Sorted, disjoint half-open UTF-16 ranges for one property. Scheme values stay in their owner. */
interface EdTextSpan { s: number; e: number; value: SchemeValue }

/* Zero-based UTF-16 offsets of the heading newline and the last hidden newline. */
interface EdFoldRange {
  s: number;
  e: number;
}
/* Internal fold: outline commands can also use EOF for the end of a subtree. */
interface EdFold extends EdFoldRange {
  owner?: true;
  n?: number;
  /* Synchronous, read-only mode predicate on a touched header's line start. */
  validHeader?: SchemeProcedure;
}

/* Small daemon-owned state for embedded agent controls; treat snapshots as read-only. */
interface EdAgentSessionState {
  sid: string;
  bufferId: string;
  epoch: number | null;
  state: string;
  steerable: boolean;
  connection: string;
  modeId: unknown;
  modes: unknown;
  configOptions: unknown;
  usage: unknown;
  sessionInfo: unknown;
  pending: Array<Record<string, unknown> & { sid: string; req: number; kind: 'permission' | 'elicitation'; epoch: number; requestKey: string }>;
}

/* A shared buffer's sync state (sync.ts). */
interface EdBufferSync {
  /** Endpoint of the transport that confirmed this replica's open, retained while offline. */
  owner?: string;
  guardedPending?: boolean;
  /* A snapshot string until the first batch; the acknowledged text is then edited in chunks. */
  sverText: EdText;
  create?: boolean;
  /* the rid of the open on its way */
  opening?: string | null;
  waiters?: unknown[];
  anchorsServer?: unknown;
  lastSel?: unknown;
  selTimer?: number | null;
  [field: string]: unknown;
}
/* A shared buffer's metadata from edwind (sync.ts). */
interface EdBufferMeta {
  file?: string | null;
  mode?: string;
  modified?: boolean;
  /* true, or why the buffer is read-only */
  readOnly?: string | boolean;
  saved?: number;
  /* 'conflict', 'deleted' */
  diskChanged?: string | null;
  eol?: string;
  fileFormat?: EdFileFormat | null;
  fileIdentity?: string | null;
  anchors?: { id: string; pos: number; label?: string }[];
  locals?: Record<string, unknown>;
  [field: string]: unknown;
}
/* A batch of ops sent to edwind and not yet acknowledged (sync.ts). */
interface EdBufferBatch {
  seq?: number;
  base?: number;
  ops: EdAppliedOp[];
  undo: { g: unknown; of?: unknown; ofCid?: unknown; re?: unknown } & Record<string, unknown>;
}
/* Another writer's cursor in a shared buffer (sync.ts). */
interface EdPresence {
  /* the writer (writerKey) and its attribution */
  key: string;
  by: unknown;
  color: string;
  label: string;
  ranges: [from: number, to: number][];
  /* when it last moved or wrote: an agent's cursor fades */
  at: number;
  agent?: boolean;
}

interface EdBufferHandle {
  readonly source: EdBuffer | null;
}

interface EdBuffer extends SchemeForeign {
  /* a number; a shared buffer has edwind's string id (sync.ts) */
  id: number | string;
  name: string;
  rope: Rope;
  excerpt?: EdBufferHandle;
  excerptList?: EdExcerptList;
  /* VER counts changes; PIN is a retention hint, not an override of the edit log budget. */
  ver: number;
  log: EdLogEntry[];
  pin: number;
  markers: Set<EdMarker | EdTempMarker>;
  temps: Set<EdMarker | EdTempMarker>;
  /* point, the mark and its activity */
  pt: number;
  mark: number | null;
  markActive: boolean;
  /* Evil's marks (positions by name) */
  marks: Record<string, number | undefined>;
  /* buffer-local variables */
  locals: Map<string, SchemeValue> | null;
  textProperties?: Map<string, EdTextSpan[]>;
  serverFaces?: EdTextSpan[];
  textFaceTick?: number;
  mode: string;
  readonly keyModeVersion: number;
  file: string | null;
  modified: boolean;
  readOnly: boolean;
  pendingUndo: EdSnap | null;
  scroll: number;
  saveLocalBuffer?: () => void;
  /* Evil */
  visual: 'char' | 'line' | 'block' | null;
  evilState: EdEvilState | undefined;
  /* the whole text (reading builds a string; assigning edits the differing middle) */
  text: string;
  marker(pos: number | null, type?: 'before' | 'after'): EdMarker;
  /* internals of editor-core: the mark's marker, the marks table, the lexer cache */
  _mark?: EdMarker;
  _marks?: Map<string, EdMarker>;
  _marksView?: Record<string, number | undefined>;
  _lv?: number;
  _lc?: Uint8Array | number[] | null;
  _ld?: unknown;
  _lcb?: Uint8Array | number[] | null;
  _ldb?: unknown;
  _llen?: number;
  /* the Lisp dialect _lc was lexed in */
  _ldia?: string;
  _lexBusy?: boolean;
  /* codeLexOf's cached version, syntax, classes and outer-code checkpoint offsets */
  _codeLex?: {
    ver: number; mode: string | undefined; line: string | null; open: string | null; close: string | null;
    cls: Uint8Array; clean: number[];
  };
  /* a frame's minibuffer */
  minibuf?: boolean;
  /* the window start it was last shown at (setWindowBuffer) */
  lastStart?: number;
  /* evil-core.ts */
  lastVisual?: { type: 'char' | 'line' | 'block'; mark: number; pt: number; toEol?: boolean; valid?: () => boolean };
  _lastVer?: number;
  /* sync.ts: a buffer edwind shares */
  shared?: boolean;
  sver?: number;
  hist?: unknown[];
  presence?: EdPresence[];
  inflight?: EdBufferBatch | null;
  queue?: EdBufferBatch[];
  sync?: EdBufferSync;
  meta?: EdBufferMeta;
  fileFormat?: EdFileFormat;
  /* The bytes last read or written through the asynchronous browser file host; null for a new file. */
  browserRevision?: string | null;
  fileCodingVersion?: number;
  saving?: boolean;
  saveError?: string | null;
  _presTick?: number;
  /* Closed folds, owner-supplied toggle targets, and the shared hidden-line prefix cache. */
  folds?: EdFold[] | null;
  _ownerFolds?: EdFold[];
  _foldCatalogueGeneration?: number;
  /* Physical line start, only while this buffer's touched fold header is being validated. */
  _validatingFoldHeader?: number;
  restriction?: { s: number; e: number };
  _foldVer?: number;
  _foldPre?: { ver: number | undefined; n: number; pre: Int32Array };
  /* The accepted disk snapshot, independent of versions auto-revert has merely noticed. */
  disk?: { stamp: string | null; revision?: EdWritableDiskRevision; watch?: false; seen?: string; conflict?: string; gone?: boolean; merged?: boolean };
  /* The filesystem authority and directory associated with a directory view. */
  directory?: EdDirectoryContext;
  /* the visited file's EditorConfig properties, as last read (editorconfig.ts) */
  editorconfig?: Map<string, string>;
  /* *compilation* and *grep*: the command it shows and its directory (compile.ts) */
  compile?: { command: string; dir: string | null };
  /* global-auto-revert-mode's look at a buffer that is not a file's (a dired listing): true when it reads B
     again (editor-prims.ts) */
  autoRevert?: (b: EdBuffer) => boolean;
  /* the last TAB that indented by the tree: the buffer's version after it and its line's start (editor-prims.ts) */
  _tab?: { ver: number; ls: number };
  _olx?: unknown;
  _mlx?: unknown;
  _vlx?: unknown;
  /* the highlighting of the shown segment (syntax.ts) */
  _sxl?: unknown;
  /* a commit message an opener waits for (vc.ts) */
  vcMessage?: VcPending;
  /* a git status, log or revision buffer, or a jj log or change buffer: its repository, what its last read gave, its folds and its lines (vc-git.ts) */
  gitView?: unknown;
  /* vc-git.ts: a rebase todo's buffer, while git waits for it */
  gitTodo?: unknown;
  _glx?: unknown;
  _mdf?: unknown;
  _mdfm?: unknown;
  /* pool.ts: the word index and running jobs */
  _wix?: { src: string; ver: number; ix: EdWordIndex; busy: boolean; next: number } | null;
  _jobs?: Map<number | symbol, number>;
  /* brain.ts: what a brain buffer shows, and the agenda's lines and their classes */
  brain?: unknown;
  brainNote?: { id: string | null; title: string; revision: number; body: string; journal?: BrainJournalDraft; unconfirmed?: string };
  brainJournalComparison?: BrainJournalDraft;
  brainBody?: { id: string; save: () => Promise<false> };
  agenda?: unknown;
  _balx?: unknown;
  /* brain.ts: the task being written in the buffer (brain-task-capture) */
  capture?: { journal?: BrainJournalDraft };
  /* ai.ts */
  _avail?: unknown;
}
interface EdBufferConstructor {
  new(name: string): EdBuffer;
  prototype: EdBuffer;
  count?: number;
}
interface EdMarkerConstructor {
  new(buffer: EdBuffer | null, pos: number | null, type?: 'before' | 'after'): EdMarker;
  prototype: EdMarker;
}

/* ---------- editor: windows and frames ---------- */

/* Half-open source text occupying one visual row. eol: the end gap is visible too. */
interface EdVisibleSpan { start: number; end: number; eol: boolean }
interface EdJumpEntry {
  display: EdBuffer;
  marker: EdMarker; // physical source gap, or the display gap for literal text
  occurrence?: number;
  fence?: EdBuffer;
}
/* A leaf of the window tree: a buffer shown in a window. el, view and ml are a page frame's elements. */
interface EdWindow extends SchemeForeign {
  id: number;
  buffer: EdBuffer;
  readonly displayBinding: object; // Identity of this uninterrupted display of buffer.
  jumps: (EdJumpEntry | null)[];
  jumpIdx: number;
  /* point while not selected, the first shown position, the last line drawn, the rows it holds */
  pt: number;
  start: number;
  _wrapStart?: { line: number; gap: number; version: number };
  lastLine: number;
  rows: number;
  onVisibleRows?: (rows: EdVisibleSpan[][]) => void;
  /* the buffers it showed, for previous-buffer */
  prev: EdBuffer[];
  /* made by popToBuffer */
  popup: boolean;
  aside?: boolean;
  dedicated: boolean;
  previewOnly?: boolean;
  previewLayout?(cols: number): void;
  parent: EdSplit | null;
  el: HTMLElement | null;
  view: HTMLElement | null;
  ml: HTMLElement | null;
  /* editor-core's caches: metrics, gutter width, view key, selection, line cache, modeline */
  _m?: EdMetrics;
  _gw?: number;
  _vc?: unknown;
  _selected?: boolean;
  _lcache?: unknown;
  _mq?: unknown;
  /* display.ts: the model frame's line cache and horizontal scroll */
  _mcache?: Map<string, unknown> | null;
  _hs?: number;
}
interface EdSplit {
  dir: 'h' | 'v';
  children: (EdWindow | EdSplit)[];
  sizes?: number[]; // the children's shares after a resize; without it they are equal
  parent: EdSplit | null;
  el: HTMLElement | null;
}
type EdWindowNode = EdWindow | EdSplit;
/* A window tree, or the vectors of a layout plan (frame-layout.ts): a split is #(DIR CHILDREN), a window longer. */
type EdPaneTree = EdWindowNode | readonly unknown[];
interface EdWindowRect { win: EdWindow; left: number; top: number; right: number; bottom: number }
interface EdWindowConstructor {
  new(buffer: EdBuffer): EdWindow;
  prototype: EdWindow;
  count?: number;
}
interface EdSplitConstructor {
  new(dir: 'h' | 'v', children: EdWindowNode[]): EdSplit;
  prototype: EdSplit;
}
/* A window's measured font metrics (page frames). */
interface EdMetrics {
  key: string;
  lh: number;
  ch0: number;
  cw: number;
  ch: number;
  [field: string]: unknown;
}

/* The state each frame has, and the headless E.implicit: a window tree, a minibuffer and the echo area. */
interface EdFrameState {
  wroot: EdWindowNode | null;
  sel: EdWindow | null;
  preview?: EdWindow | null;
  winHistory: EdWinConfig[];
  winFuture: EdWinConfig[];
  minibuf: EdBuffer;
  mini: EdMini | null;
  miniFlash: string;
  echo: string;
  prompt: string | null;
  focused: boolean;
  restoreScroll: boolean;
  recenter: unknown;
}
/* A frame: a page frame (root and parts are elements) or a model frame (backend, display.ts). */
interface EdFrame extends EdFrameState, SchemeForeign {
  id: number;
  root: HTMLElement | null;
  parts: Record<string, HTMLElement>;
  kind: 'console' | 'card';
  fontSize: number | null;
  /* made by the older makeFrame(root, parts) */
  legacy: boolean;
  /* the page listeners to remove on deleteFrame: [target, type, fn, options] */
  listeners: [EventTargetLike, string, (ev: any) => void, unknown?][]; // any: DOM listeners take their own event types
  /* a model frame */
  backend?: EdDisplayBackend;
  theme?: 'light' | 'dark' | null;
  lastModel?: EdDisplayModel;
  /* the render key, the presence fade timer, the model layout and mouse state (display.ts) */
  _rkey?: string | null;
  _fadeTimer?: number;
  _layout?: unknown;
  _mouse?: { from: number | null; win: EdWindow | null; dragged: boolean };
  /* the font size text-scale steps from (editor-prims.ts), the point last reported (sync.ts) */
  baseFontSize?: number;
  _lastPoint?: string;
  el(name: string): HTMLElement | null;
  readonly buffer: EdBuffer | null;
  focus(): void;
  blur(): void;
  showBuffer<T extends EdBuffer | string>(b: T): T;
  point(): number;
  setPoint(p: number): number;
  lineTop(pos: number): number | null;
  posFromPoint(x: number, y: number): number | null;
  unacked(): boolean;
  setFontSize(px: number): void;
  destroy(): void;
}
/* Anything addEventListener works on. */
interface EventTargetLike {
  removeEventListener(type: string, fn: (ev: any) => void, opts?: any): void; // any: as lib.dom's EventTarget
}
interface EdFrameConstructor {
  new(root: HTMLElement | null, parts: Record<string, HTMLElement>): EdFrame;
  prototype: EdFrame;
  count: number | undefined;
}
interface EdFrameStateConstructor {
  new(): EdFrameState;
  prototype: EdFrameState;
}
/* Ed.makeFrame's options: a built page frame (kind, buffer, fontSize), a model frame (backend, theme) or the
   older parts table. */
interface EdMakeFrameOpts {
  buffer?: EdBuffer | string;
  kind?: 'console' | 'card';
  fontSize?: number;
  backend?: EdDisplayBackend;
  theme?: 'light' | 'dark' | null;
  [part: string]: unknown;
}
/* Ed.onFrameEvent's event. */
interface EdFrameEvent {
  type: 'edited' | 'point' | 'focus' | 'blur' | 'status' | string;
  frame: EdFrame | null;
  buffer: EdBuffer | null;
}

/* ---------- editor: keymaps and keys ---------- */

/* A key binding: a command (symbol or procedure), a keymap (a prefix), PREFIX, or a Scheme value. */
type EdBinding = SchemeValue | symbol;
interface EdKeymap extends SchemeForeign {
  name: string;
  map: Map<string, EdBinding>;
  parent: EdKeymap | null;
}
interface EdKeymapConstructor {
  new(name?: string | null): EdKeymap;
  prototype: EdKeymap;
}
/* What Ed.keyName reads from a keydown: the page's KeyboardEvent, or gui.ts's copy of one. */
interface EdKeyEvent {
  key: string;
  code?: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
  getModifierState?(key: string): boolean;
}
/* What the selected buffer was when a device key started a command (Ed.takeFreshKey). */
interface EdFreshKey {
  readonly frame: EdFrameState; readonly window: EdWindow | null | undefined; readonly generation: number;
  readonly buffer: EdBuffer; readonly ver: number; readonly pt: number; readonly locals: unknown;
  /* the command the host dispatched the key to */
  readonly command: SchemeValue;
}
/* An entry of the key queue: K, typed by the user (REAL) or replayed. */
interface EdQueuedKey {
  k: string;
  real: boolean;
  noRecord?: boolean;
  again?: boolean; // Typed again by a command, as . and a counted insertion do: no part of a new change.
  frame?: EdFrame | null;
  generation?: number;
  resumed?: number; // Selection generation in which a parked frame's bounded input was resumed.
  pasteText?: string;
  confirmation?: object;
  keyboard?: boolean; // A raw host key, not even trusted composed text or a prompt button.
  typeahead?: boolean; // A device key queued while another command was running.
  commandOrigin?: object; // Host authority captured at ingress, never reconstructed from a replay.
  commandPoint?: number; // At dequeue: earlier queued motion applies, this key's hooks cannot redirect its row.
  clipboard?: EdQueuedClipboardCommand;
  tangleInput?: () => boolean;
}
/* The lexer's character classes (Ed.C). */
interface EdLexClasses {
  PLAIN: number; CMT: number; STR: number; PAR: number; NUM: number; KW: number; FN: number; CONST: number; QUO: number; DOC: number;
}
/* Ed.lexOf: the class of each character, and the depth data. */
interface EdLexResult {
  cls: Uint8Array | number[];
  d?: unknown;
  [field: string]: unknown;
}

/* ---------- editor: modes and variables ---------- */

interface EdMinorMode {
  name: string;
  variable: string;
  global: boolean;
  lighter: string;
  [field: string]: unknown;
}
/* A variable made buffer-local: its default, and whether setting it makes it local (auto). */
interface EdLocalized {
  def: SchemeValue;
  auto: boolean;
  changed?: (buffer: EdBuffer | null) => void; // null when the default value changes
}

/* ---------- editor: the minibuffer ---------- */

/* A completion table: the candidates for the input. */
type EdCompleter = (input: string) => string[];
interface EdPromptCancel { cancelled: boolean; onCancel: (() => void) | null }
/* Who reads keys (startKeyRead): an owner (the command loop and its command threads) or a guest, its thread, and
   when its read started (of two guests the earlier reads). */
interface EdKeyReaderClass { guest: boolean; thread: SchemeThreadState | null; started: number; turn?: EdKeyTurn | null }
/* The turn of a live evaluation to ask (keyTurn), for the frame it was asked in; ASKED in this slice. */
interface EdKeyTurn { thread: SchemeThreadState; granted: Promise<void>; frame: EdFrameState; asked: boolean; over: boolean; end(): void }
interface EdMiniOpts {
  cancel?: EdPromptCancel;
  /* the history list, or the kind whose history to use */
  history?: string[];
  kind?: string;
  deferHistory?: boolean;
  /* no candidate selected at first */
  noIndex?: boolean;
  /* The minibuffer is open. The call of readMini can return before that: an evaluation waits for its turn. */
  onOpen?: () => void;
  onChange?: (text: string) => void;
  onKeyboardLine?: (text: string) => void; // A literal line entered and submitted by raw keys.
  onFreshSubmit?: () => void; // Submitted by a device RET in this frame and input generation.
  onSelect?: (cand: string | null, text: string) => void;
  /* A paged source can suspend an action on m.pending, or complete it itself. */
  beforeAction?: (kind: EdMiniAction, candidates: string[]) => boolean | void;
  onExit?: () => void;
  /* Handle a key within this prompt, returning true to skip normal dispatch. */
  onKey?: (key: string) => boolean;
  /* the input must be a candidate */
  require?: boolean;
  def?: string;
  keepOrder?: boolean;
  listOrder?: boolean;
  /* Keep large rankings interruptible on hosts without a matching worker. */
  incrementalRank?: boolean;
  query?: (input: string) => string;
  group?: (cand: string) => number;
  match?: (cand: string) => string;
  annotate?: ((cand: string) => string) | null;
  label?: (cand: string) => string;
  /* where the completed field starts in the input (a path's last component): the candidates complete what
     follows, and what is before stays as typed */
  boundary?: (input: string) => number;
  [opt: string]: unknown;
}
/* E.mini: the minibuffer being read. */
type EdMiniAction = 'accept' | 'literal' | 'insert' | 'complete';
interface EdMini {
  prompt: string;
  status?: string;
  completer: EdCompleter | null;
  opts: EdMiniOpts;
  histIdx: number;
  history: string[];
  done: { value: string; quit?: undefined } | { quit: true; value?: undefined } | { error: unknown } | null;
  index: number;
  cache: string[] | null;
  cacheKey: string | null;
  held?: { input: string; key: string };
  lostSelection?: boolean;
  action?: { kind: EdMiniAction; input: string };
  highlights?: FuzzyRanks;
  scroll: number;
  rankList?: FuzzyList;
  rankKeys?: string[] | null;
  rankLarge?: boolean;
  pending?: Promise<void> | null;
}
interface EdPrescientState { tick: number; kinds: Record<string, Record<string, [number, number]>> }
/* Display of a recursive search; command state (keys, retries, history) is Scheme-owned. */
interface EdIsearch {
  dir: number;
  str: string;
  literalCase: 'sensitive' | 'insensitive' | 'smart' | null;
  failing: boolean;
  wrapped: boolean;
  match: [number, number] | null;
  b: EdBuffer;
  w: EdWindow | null;
  ver: number;
}
interface EdSearchPaint {
  b: EdBuffer;
  ver: number;
  spans: [number, number][];
  current: [number, number] | null;
  option: string | null;
  restriction: EdBuffer['restriction'];
}

/* ---------- editor: redisplay ---------- */

/* Native entries in a tab's winner history. */
type EdWinConfig =
  | { dir?: undefined; windowId: number; ref: EdBufferHandle; name: string; pt: number; start: number; sel: boolean; popup: boolean }
  | { dir: 'h' | 'v'; children: EdWinConfig[]; sizes?: number[] };
/* A rendered line (renderBuffer): offset O, length N, classes CL, its HTML or its runs and text. */
interface EdRenderedLine {
  o: number;
  n: number | null;
  cl: boolean;
  html: string | undefined;
  pulse: boolean;
  runs?: EdRun[];
  text?: string;
}
type EdRenderedLines = EdRenderedLine[] & { seg?: string; cache?: Map<string, unknown> | null };
/* Remaining UTF-16 units of extra source context for one projection render.
   When a lexer cannot get exact context within this budget it may leave its faces unset. */
interface EdLexBudget { remaining: number }
/* A run of a rendered line: S..E with classes CLS; K marks the cursor, end-of-line and other pieces, T their text. */
interface EdRun {
  s: number;
  e: number;
  cls: string;
  k?: string;
  t?: string;
}
/* A secondary cursor's point and selection, scoped to the window being rendered. */
type EdRenderCursor = Pick<EdBuffer, 'pt' | 'mark' | 'markActive' | 'visual'>;
interface EdRenderOpts {
  runs?: boolean;
  html?: boolean;
  lines?: boolean;
  pt?: number;
  from?: number;
  count?: number;
  cursors?: readonly EdRenderCursor[];
  /* A parked window's own selection. Undefined uses the buffer's; null suppresses it. */
  primaryRegion?: EdRenderCursor | null;
  [opt: string]: unknown;
}
/* What hooks.look gives a window: cursor and echo/modeline parts the modes add. */
interface EdLook {
  cursor?: string;
  onChar?: boolean;
  tag?: string;
  state?: string;
  extra?: string;
  showcmd?: string;
  stateEcho?: string;
  prefixHelp?: unknown;
  [field: string]: unknown;
}
/* Ed.windowState. */
interface EdWindowState {
  b: EdBuffer;
  selected: boolean;
  look: EdLook;
  numbers: 'relative' | 'absolute' | null;
  centered: boolean;
  nowrap: boolean;
  active: boolean;
  pt: number;
  opts: EdRenderOpts;
}
interface EdModelineFields {
  tag: string;
  state: string;
  mark: string;
  name: string;
  pos: string;
  mode: string;
  extra: string;
  sync: string;
  cmd: string;
  [field: string]: unknown;
}
interface EdMiniView {
  count: string | null;
  prompt: string;
  flash: string;
  items: { label: string; ann: string; sel: boolean; marks: [number, number][] }[];
  pad: number;
}

/* ---------- editor: E, the editor state ---------- */

type EdEvilState = 'normal' | 'insert' | 'visual' | 'replace' | 'operator' | 'motion' | 'emacs';
/* An Evil register's contents. */
interface EdRegister {
  text: string;
  type: 'char' | 'line' | 'block' | string;
  keys?: string[];
}

/* E: one object of editor state. The fields from root to recenter read and write the frame being worked on
   (EdFrameState); the ones below the core's are set by the files named. */
interface EdState {
  headless: boolean;
  host: EdHost;
  frames: EdFrame[];
  frame: EdFrame | null;
  /* the state when there is no frame */
  implicit: EdFrameState;
  readonly buffers: readonly EdBuffer[];
  /* the selected window's buffer */
  win: EdBuffer | null;
  /* the buffer commands act on (the minibuffer while one is read) */
  current: EdBuffer;
  history: string[];
  pendingKeys: string;
  /* the prefix argument: a number, '-', (4) as [4], or null */
  prefixArg: SchemeValue;
  keepPrefix: boolean;
  uArg: boolean;
  uDigits: string | null;
  /* recursive minibuffer depth */
  depth: number;
  lastCommand: SchemeValue;
  thisCommand: SchemeValue;
  thisKeys: string;
  cmdSeq: number;
  /** What went wrong in the user's init.scm: the start's other messages stand below it until the first command. */
  startError: string | null;
  killRing: string[];
  killIdx: number;
  isearch: EdIsearch | null;
  cursorGoal: readonly [object, SchemeValue, number, SchemeValue] | null;
  inhibitRO: boolean;
  pasteText: string;
  /* Frame Scheme timers: retain the timeout handle until its callback runs or is cancelled. */
  timers: Map<unknown, number>;
  suppressUndo: boolean;
  noUndo: boolean;
  /* commands started and not yet finished (more than one in a recursive edit) */
  running: number;
  /* the frame being worked on (accessors) */
  root: EdWindowNode | null;
  sel: EdWindow | null;
  winHistory: EdWinConfig[];
  winFuture: EdWinConfig[];
  mini: EdMini | null;
  minibuf: EdBuffer;
  miniFlash: string;
  echo: string;
  prompt: string | null;
  focused: boolean;
  restoreScroll: boolean;
  recenter: unknown;
  /* set by editor-core as it runs */
  /* who makes the edit being applied: local, remote, server, agent, disk */
  editOrigin: string;
  macroRun?: number; // of the macro (@) whose keys are typed now, the outermost one
  avy?: { win: EdWindow; labels: Map<number, string> } | null;
  /* the line pulse-momentary-highlight lights: buffer B, line start LS, since T */
  pulse?: { b: EdBuffer; ls: number; t: number } | null;
  metricsGen: number;
  sizeGen?: number;
  inFrame?: boolean;
  idle?: boolean;
  lastKeyReal?: boolean;
  keepMark?: boolean;
  booted?: boolean;
  inhibitModHooks?: boolean;
  /* evil-core.ts */
  evil?: boolean;
  registers: Record<string, EdRegister | undefined>;
  search: { pattern: string | null; dir: number; offset?: string } & Record<string, unknown>;
  exHistory?: string[];
  dotLast?: unknown;
  dotCand?: { keys: string[]; startVer: number; buf: EdBuffer; startState: EdEvilState | null; cmd: SchemeValue; vis: unknown } | null;
  macro?: { reg: string; keys: string[] } | null;
  lastMacro?: string | null;
  ins?: { buffer: EdBuffer; count: number; prefix: string[]; keys: string[]; replaying: boolean; finish: EdInsertFinish | null;
    replaced: EdReplaced[];
    /* the blanks a command put on a new line, and how many keys had been typed then: gone again if nothing follows */
    indented: { text: string; keys: number } | null;
    /* where C-o left the text, and the state it goes back to */
    left: { state: 'insert' | 'replace'; at: number; clamped: number; ver: number; line: number; atEnd: boolean } | null } | null;
  countStr?: string;
  register?: string | null;
  opShow?: string;
  ex?: { owner: EdBuffer; lines: [number, number] | null; arg: string | null; bang: boolean; name: string; line: string } & Record<string, unknown> | null;
  oneShot?: unknown;
  aux: Map<string, EdKeymap>;
  blockCols?: { buffer: EdBuffer; beg: number; end: number; c1: number; c2: number; l1: number; l2: number; rows?: [number, number][] } | null;
  /* the class an operator throws to stop (evil-core.ts) */
  OpDone?: new () => object;
  lastEx?: string | null;
  /* complete.ts: the completion popup */
  corfu?: { start: number; prefix: string; cands: EdCompletion[]; index: number; scroll: number; auto: boolean; wiki?: unknown } | null;
  /* editor-prims.ts: the board leader key */
  leaderKey?: string;
  /* stack.ts and others */
  snipeHl?: { b: EdBuffer; str: string; whole?: boolean; fwd?: boolean; pt: number } | null;
  bookmarks?: Record<string, { buffer: string; file: string | null; pt: number } | { excerpt: string }>;
  [field: string]: unknown;
}

interface EdHistoryInspect { version?: number; offset?: number; time?: number; writer?: string }
interface EdRetainedVersion {
  version: number;
  latest: number;
  oldest: number;
  at: number | null;
  by: unknown;
  text: string;
  incarnation: string;
}
interface EdHistoryOwner {
  title: string;
  valid?(): boolean;
  inspect(request: EdHistoryInspect, cancel?: EdPromptCancel): Promise<EdRetainedVersion>;
  restore(version: EdRetainedVersion, cancel?: EdPromptCancel): Promise<void>;
  writerLabel(by: unknown): string;
  writers?(): string[];
  undoWriter?(writer: string, preview?: EdRetainedVersion): { version: number; partial: boolean } | null;
}

/* ---------- editor: hooks (Ed.hooks) ----------
   The seams other files plug into; editor-core calls each when set. Several files chain the previous one. */
interface EdFormatSaveApproval { source: EdBuffer; check: () => void; changed: () => void }

interface EdHooks {
  guardShared?: (source: EdBuffer) => (() => boolean) | null;
  planGuardedHistory?: (source: EdBuffer, undo: boolean, branch?: number) => EdGuardHistory;
  commitGuarded?: (source: EdBuffer, valid: () => boolean, ops: EdAppliedOp[], history?: EdGuardHistory, delivery?: EdGuardDelivery) => Promise<void>;
  cancelGuarded?: (source: EdBuffer) => boolean;
  /* the major mode for a buffer name (markdown.ts) */
  modeFor?: ((name: string) => string | null | undefined) | null;
  /* Unmasked closed source/data fence at POS (opener or body). A staged text is queried without the live cache. */
  fenceBody?: (b: EdBuffer, pos: number, text?: EdText) => EdFenceBody | null;
  /* True outside a language body, false inside, undefined if answering would require parsing. */
  plainWriteSurface?: (b: EdBuffer, pos: number) => boolean | undefined;
  /* Disk receipt, source incarnation or accessible range changed without a text edit. */
  documentBaselineChanged?: (b: EdBuffer) => void;
  /* Revalidate an unchanged current occurrence after staging only body edits and shifting its closer. */
  fenceDraftBody?: (b: EdBuffer, prev: EdFenceBody, text: EdPhysicalText, close: number, rows: EdChangedSpan[]) => EdFenceBody | null;
  /* Initialize a mode when its buffer is used, rather than at startup. */
  prepareBuffer?: (b: EdBuffer) => void;
  /* Versioned non-text special-buffer structure, installed after shared metadata. */
  bufferMeta?: ((b: EdBuffer, locals: Record<string, unknown>, ver: number) => void) | null;
  localAnchors?: (b: EdBuffer) => readonly { id: string; pos: number; label?: string }[];
  textFacesChanged?: (b: EdBuffer) => void;
  /* Only installed by the served agent UI: pending draft acks and touch-scrolled viewports. */
  syncBufferState?: (m: { t: string; buf?: string; msg?: string }) => void;
  keepWindowStart?: (w: EdWindow, selected: boolean) => boolean;
  /* after edits were applied to B (sync.ts sends them) */
  applied?: ((b: EdBuffer, ops: EdAppliedOp[], origin: unknown) => void) | null;
  /* The third argument supplies the actual operations for an atomic edit published at its final revision.
     With neither an entry nor a batch, there is no incremental delta. */
  edited?: ((b: EdBuffer, entry: EdLogEntry | null, batch?: { ops: readonly EdAppliedOp[]; ver: number }) => void) | null;
  /* Excerpts refresh after the source's text and fence index have been updated. */
  excerptChanged?: (source: EdBuffer, ops: EdAppliedOp[] | null) => void;
  /* The owner of a locally retained file journal (native standalone only). */
  retainedHistory?: (b: EdBuffer) => EdHistoryOwner | null;
  bufferKilled?: (b: EdBuffer) => void;
  /* brain.ts: a save of a Brain draft may have changed Brain, to the record TOOK when Brain answered; brain-status.ts shows it and reads its dashboard again. */
  brainChanged?: (took?: Record<string, unknown>) => void;
  /* Reject an edit before it changes the rope, e.g. a REPL's protected transcript. */
  checkEdit?: (b: EdBuffer, pos: number, del: number, ins: string) => void;
  interruptEvaluation?: () => void;
  /* Only edwind installs this. The work goes through its configured process hub, not host.runProgram. */
  hubProgram?: (argv: string[], timeoutMs: number, output?: (stream: 'stdout' | 'stderr', text: string) => void, input?: string | null, outputFile?: string) =>
    { result: Promise<[number | false, string, string]>; cancel(): void };
  /* before a key is dispatched: true when the hook consumed it */
  beforeKey?: ((k: string) => Promise<boolean | void> | boolean | void) | null;
  /* Capture the user's displayed target before queueing. After key lookup, a returned guard runs
     immediately before invocation and follows an interactive lifecycle command through its later checks. */
  captureCommandInput?: (b: EdBuffer) => object | undefined;
  beforeKeyCommand?: (def: SchemeValue, b: EdBuffer, origin: object | undefined) => void | (() => void);
  /* Host-only command bound to the displayed debugger target at input ingress. */
  bindDebuggerCommand?: (def: SchemeValue, b: EdBuffer, event?: EdQueuedKey) => (() => SchemeValue | Promise<SchemeValue>) | undefined;
  bindDebuggerClose?: (b: EdBuffer, origin: object | undefined) => EdDebuggerClose | undefined;
  recordKey?: ((it: EdQueuedKey, ofMacro?: boolean) => void) | null;
  undefinedKey?: ((seq: string, cancelled?: boolean) => void) | null;
  /* Bound checked language writes to the initiating display before any command hooks run. */
  beginWorkspaceCommand?: () => (() => void) | undefined;
  preCommand?: ((def: SchemeValue, b: EdBuffer) => void) | null;
  postCommand?: ((def: SchemeValue, b: EdBuffer, failed: boolean) => void) | null;
  resetRowGoal?: (def: SchemeValue, b: EdBuffer) => (() => void) | undefined;
  localBoard?: (command: string, args: unknown[]) => Promise<EdServerReply> | undefined;
  localAgentSessions?: {
    call(cmd: string, args: unknown[]): Promise<unknown>;
    open(id: string): EdBuffer | Promise<EdBuffer>;
    origin(url: string): string | null;
  };
  localAi?: {
    call(cmd: string, args: unknown[], buffer?: EdBuffer): Promise<{ value?: unknown; error?: { report: string } }>;
    buffer(id: string): EdBuffer | null;
    cancel(ticket: string, frame: EdFrame): void;
    fileBuffer(buffer: EdBuffer): boolean;
    run(command: SchemeProcedure, args: SchemeValue[], typed: string | null): Promise<SchemeValue>;
  };
  aiReview?: (kind: string, prompt: string, preview: string, cancel: EdPromptCancel) => Promise<{ review: true; approved: boolean }>;
  /* before the command NAME runs from the command loop with ARGS: when it saves buffers in format-on-save-mode,
     their formatting, giving what to say once the command is done (format.ts); else null */
  formatOnSave?: ((name: string, args: SchemeValue[], approved?: EdFormatSaveApproval) => Promise<() => void> | null) | null;
  /* the keymaps of B's Evil state, ahead of the mode's */
  stateMaps?: ((b: EdBuffer) => EdKeymap[]) | null;
  canSelfInsert?: ((b: EdBuffer) => boolean) | null;
  clampPoint?: ((b: EdBuffer) => void) | null;
  /* around a command typed into a private draft, which runs no other hooks */
  replayCommand?: (def: SchemeValue, draft: EdBuffer, when: 'before' | 'after' | 'failed') => void;
  /* a key found nothing, was refused or broke, or was cancelled: true if the replayed keys after it are typed all the same */
  keepReplay?: (why: 'nothing' | 'error' | 'quit') => boolean;
  /* the keys of a macro were cancelled, all of them; true if an insertion goes on */
  replayEnded?: () => boolean;
  /* inside an insert session: undo groups it as one step */
  inSession?: ((b: EdBuffer) => boolean) | null;
  endInsertGroup?: (b: EdBuffer) => void; // what is typed on is another step
  cancelStaleFenceModal?: () => boolean;
  finishFenceModal?: (view: EdBuffer, owner: EdBuffer, accepted: boolean, selection?: EdBuffer['lastVisual']) => void;
  sexpEnd?: ((b: EdBuffer) => number) | null;
  nativePaste?: (() => boolean) | null;
  /* the oldest log version a cache still needs */
  logFloor?: ((b: EdBuffer) => number) | null;
  /* the look of window W on B */
  look?: ((b: EdBuffer, w?: EdWindow) => EdLook) | null;
  /* The mode's lexer for a segment. Projected requests come with a budget for extra source context. */
  lexSeg?: ((b: EdBuffer, from: number, to: number, seg: string, budget?: EdLexBudget) => unknown) | null;
  /* folding (markdown-outline.ts) */
  ellipsis?: ((b?: EdBuffer) => string) | null;
  foldEnd?: ((b: EdBuffer, e: number) => number) | null;
  /* the mouse (evil-ex.ts, markdown.ts) */
  mouseDown?: ((b: EdBuffer, pos: number, ev?: { button?: number; shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; detail?: number }) => void) | null;
  mouseDrag?: ((b: EdBuffer, from: number, p: number) => void) | null;
  miniExit?: ((m: EdMini) => void) | null;
  /* file-tree.ts: read a path with directory completion, or resolve a visit without starting it.
     The visit target is Dired's arguments, a backend-specific file opener or null for a normal visit. */
  readFileName?: EdFileNameReader | null;
  cancelFileNameStart?: (frame: EdFrameState) => boolean;
  findDirectory?: ((name: string, localOnly?: boolean, background?: boolean) => EdFileTarget | Promise<EdFileTarget>) | null;
  selectedFileTarget?: (selection: SchemeValue) => EdFileTarget | Promise<EdFileTarget>;
  /* The selected Dired directory, when it belongs to a browser store. */
  browserDirectory?: (b: EdBuffer) => string | undefined;
  remoteFiles?: EdRemoteFiles;
  /* edwinclient, the desktop program attached to edwind (native/js/main.ts): PATH is the notes directory or
     under it, so its files are edwind's and not the program's own. CANONICAL is only for a
     physical path already verified against its open descriptor; do not resolve it again. */
  servedPath?: ((path: string, canonical?: true) => boolean) | null;
  servedRoot?: string;
  /* the files offered by find-file, and the file visits (stack.ts) */
  recentFiles?: (() => string[]) | null;
  recentVisits?: ((verify?: boolean) => string[]) | null;
  /* the projects FILES belong to, in their order, at most MAX */
  recentProjects?: ((files: readonly string[], max: number) => string[]) | null;
  visited?: ((b: EdBuffer, name: string, fresh: boolean, displayed?: boolean) => void) | null;
  wrote?: ((b: EdBuffer, name: string) => void) | null;
  /* files made (1), changed (2) or deleted (3), by absolute path, as Ed.Store's writes, global-auto-revert-mode's
     looks and dired's listings see them; set only while a language server watches files (lsp.ts) */
  filesChanged?: ((changes: { path: string; type: 1 | 2 | 3 }[]) => void) | null;
  /* standalone's shared three-way merge of saved, local, and incoming texts */
  mergeDisk?: ((base: string, ours: string, theirs: string) => { text: string; conflict: false } | { text: null; conflict: true }) | null;
  /* redisplay: overlays, presence, a model frame's draw (complete.ts, stack.ts, sync.ts, display.ts) */
  renderOverlay?: ((f?: EdFrame) => void) | null;
  renderPresence?: ((f: EdFrame) => void) | null;
  renderModel?: ((f: EdFrame) => void) | null;
  lineAdornments?: (b: EdBuffer) => ReadonlyMap<number, { text: string; error: boolean }> | undefined;
  schemeHighlight?: (b: EdBuffer) => [number, number] | null;
  /* the page's frame wiring (editor-prims.ts) */
  wireFrame?: ((f: EdFrame) => void) | null;
  wireWindow?: ((w: EdWindow) => void) | null;
  /* the page: open a page by name, give the keyboard back */
  openPage?: ((name: string) => unknown) | null;
  leaveFrame?: ((f: EdFrame) => void) | null;
  /* more [[link]] targets than notes and pages: the board's cards and folders, each with its annotation (markdown.ts) */
  linkNames?: (() => { name: string; ann: string }[]) | null;
  /* boot: before the shipped Scheme's keymaps are filled, and between it and the user's init */
  setup?: (() => void) | null;
  beforeUserInit?: (() => void) | null;
  /* edwind (sync.ts) */
  modeStatus?: ((b: EdBuffer, frame?: EdFrameState) => string) | null;
  /* a buffer's own mode line: its title, then what is said quietly */
  modeLine?: (b: EdBuffer) => [string, string] | undefined;
  statusKey?: (() => string) | null;
  serverCommand?: ((name: string, f?: SchemeProcedure) => unknown) | null;
  loadPrimitiveDocs?: (f: SchemeProcedure) => Promise<void> | undefined;
  visit?: ((name: string, display?: boolean, background?: boolean) => EdBuffer | null | Promise<EdBuffer | null | false>) | null;
  saveShared?: ((b: EdBuffer, reviewOrigin?: () => boolean) => boolean | Promise<boolean>) | null;
  setSharedFileCoding?: ((b: EdBuffer, coding: EdFileCoding) => unknown) | null;
  captureCloseGuard?: (b: EdBuffer) => (() => void) | undefined;
  debuggerLayoutActive?: boolean;
  killShared?: ((b: EdBuffer) => unknown) | null;
  undoShared?: ((b: EdBuffer, macros?: boolean) => unknown) | null;
  redoShared?: ((b: EdBuffer, branch?: number, macros?: boolean) => unknown) | null;
  /* the host: kill-emacs and suspend-frame (native main.ts) */
  killEmacs?: ((code: number, check?: () => void) => void | Promise<void>) | null;
  suspendFrame?: (() => void) | null;
}

type EdKeyboardDiscard = (processCode?: number) => Promise<SchemeValue>;

type EdListLineRangeResolver = (text: Rope, sourceOffset: number, owner: EdBuffer) => [number, number];

/* ---------- editor: Ed, the editor's API (editor-core.ts) ----------
   editor-core.ts makes the object; the members marked "set by" are added by the file named, when it loads. */
type EdYankState = Pick<EdState, 'killRing' | 'killIdx' | 'registers'>;
interface EdApi {
  E: EdState;
  hooks: EdHooks;
  host: EdHost;
  isolateYanks(buffer: EdBuffer): void;
  yankState(buffer?: EdBuffer): EdYankState;
  inlineImages: {
    active(frame: EdFrame, buffer: EdBuffer): boolean;
    at(frame: EdFrame, buffer: EdBuffer, line: number): readonly EdInlineImageView[] | undefined;
  };
  /* frames */
  Frame: EdFrameConstructor;
  FrameState: EdFrameStateConstructor;
  makeFrame(root: HTMLElement | null, opts?: EdMakeFrameOpts): EdFrame;
  frameLive(value: SchemeValue): value is EdFrame;
  selectFrame(f: EdFrame): EdFrame;
  deleteFrame(f: EdFrame): boolean;
  onFrameEvent(fn: (ev: EdFrameEvent) => void): () => void;
  /** Subscribe to changes of a live frame's selected buffer identity. Calls synchronously
   * after the new target is installed, not on registration. Returns an idempotent
   * unsubscribe; destroying the frame removes all its subscriptions. */
  onSelectedBufferChange(frame: EdFrame, changed: () => void): () => void;
  frameEvent(type: string, frame: EdFrame | null, buffer?: EdBuffer | null): void;
  frameScale(f: EdFrame): number;
  withFrame<T>(f: EdFrameState | null, fn: () => T): T;
  frameContext(): EdFrameState;
  allWindows(): EdWindow[];
  allMinibufs(): EdBuffer[];
  renderFrame(f: EdFrame): void;
  rectAt(w: EdWindow, p: number, len: number): { left: number; top: number; width: number; height: number } | null;
  drawn(s: string): string;
  scheduleRender(): void;
  FRAME_CSS: string;
  /* Replace all closed folds (both offsets must be newlines); read a detached snapshot. */
  setBufferFolds(b: EdBuffer, ranges: readonly EdFoldRange[]): void;
  getBufferFolds(b: EdBuffer): EdFoldRange[];
  /* text and edits */
  Marker: EdMarkerConstructor;
  shiftMarkers(b: EdBuffer, pos: number, del: number, ins: number, entry?: EdLogEntry): void;
  editText(b: EdBuffer, pos: number, n: number, ins: string): string;
  planHitsReadOnlyText(b: EdBuffer, ops: readonly EdAppliedOp[]): boolean;
  applyOps(b: EdBuffer, ops: EdEditOp[], origin?: string, whole?: string): EdAppliedOp[];
  checkSequencedOps(b: EdBuffer, ops: EdAppliedOp[], origin: string): void;
  installSequencedOps(b: EdBuffer, ops: EdAppliedOp[], origin: string): number;
  notifySequencedOps(b: EdBuffer, ops: EdAppliedOp[], origin: string): void;
  applyCheckedExcerptOps(b: EdBuffer, ops: EdEditOp[], validate: () => void): void;
  captureBufferEditTarget(): EdBufferEditTarget;
  isBufferEditTarget(v: SchemeValue): v is EdBufferEditTarget;
  beginBufferEditPlan(): { commit(): void; close(): void };
  dispatchTypedHandler(ch: string, count: number, check?: (source: EdBuffer, draft: EdBuffer, edits: EdCursorPatch[]) => void): boolean;
  typedEditSource(b: EdBuffer): EdBuffer;
  inBufferEditPlan(b?: EdBuffer): boolean;
  checkSaveContext(): void;
  requireLocalReplay(cmd: SchemeValue): void;
  checkDocumentRange(b: EdBuffer, from: number, to: number): void;
  joinDocumentOps(text: EdText, ops: EdAppliedOp[]): void;
  applyWorkspaceOps(batches: { b: EdBuffer; ops: EdEditOp[] }[], own: EdBuffer | null, validate?: () => void,
    beforePublish?: (participants: Iterable<EdBuffer>) => void): void;
  /* the line diff (Rope.diffLines), and B's text replaced by it: unchanged lines keep point and markers */
  diffLines: RopeConstructor['diffLines'];
  applyLineDiff(b: EdBuffer, text: string, origin?: string, limit?: number): EdAppliedOp[];
  withOrigin<T>(origin: unknown, f: () => T): T;
  /* run an AI tool's work: the programs it starts get BRAIN_AGENT=1 (agentEnv adds it to ENV meanwhile) */
  asAgent<T>(f: () => T): T;
  asAgentG<T>(body: Generator<SchemeValue, T, SchemeValue>): Generator<SchemeValue, T, SchemeValue>;
  agentEnv(env?: Record<string, string | null>): Record<string, string | null> | undefined;
  runHookSafely(name: string, args?: SchemeValue[]): void;
  removeHookEverywhere(name: string, f: SchemeValue): void;
  /* buffer-local variables and modes */
  localized: Map<string, EdLocalized>;
  localize(name: string): EdLocalized;
  makeLocal(b: EdBuffer, name: string): void;
  setLocal(b: EdBuffer, name: string, value: SchemeValue): SchemeValue;
  killLocal(b: EdBuffer, name: string): void;
  localValue(b: Pick<Partial<EdBuffer>, 'locals'>, name: string): SchemeValue;
  defaultValue(name: string): SchemeValue;
  setDefault<T extends SchemeValue>(name: string, v: T): T;
  minorModes: Map<string, EdMinorMode>;
  minorOn(b: EdBuffer, m: EdMinorMode): boolean;
  modeParents: Map<string, string>;
  modeChain(mode: string): string[];
  lighters(b: EdBuffer): string;
  installAgentSessions(steer: boolean): void;
  installAgentTranscript(steer: boolean): void;
  installAgentPrompts(steer: boolean): void;
  /* SEND reaches the owner with a written message, which agentSessions.call and rpc refuse; BEGIN starts an agent and
     returns the key of that start */
  installAgentTree(steer: boolean, send: (cmd: string, args: unknown[]) => Promise<unknown>, begin: (start: Record<string, unknown>) => string): void;
  installAgentSurface(): void;
  /* SHOW empties B's surface and puts B in MODE */
  /** A session Workbench knows by ID, for agent-tree-open; there once a hub is set up. */
  workbenchAgent?(id: string, name: string): SchemeValue;
  /** The reported session an AGENT or a list row names, and the helper in it that AGENT is. */
  agentOf?(x: SchemeValue): { id: string; agent?: string };
  agentSurface: {
    show(b: EdBuffer, mode: string): SchemeValue;
    /* the key of the block of B at the offset POS */
    key(b: EdBuffer, pos: number): string | undefined;
  };
  agentTranscript: {
    install(b: EdBuffer, meta: Record<string, unknown>, ver: number): void;
    /* a draft's destination from a transcript VIEW handle, and the prompt to recall at its point */
    target(view: SchemeValue): { sid: string; epoch: number };
    recalled(view: SchemeValue): { sid: string; epoch: number; seq: number };
  };
  agentSessions: {
    rpc(cmd: string, args?: unknown[]): Promise<unknown>;
    /* the owner's commands but those that send a message or a fork, in the daemon or in this process */
    call(cmd: string, args?: unknown[]): Promise<unknown>;
    show(id: string): Promise<EdBuffer>;
    open(sid: string, epoch?: number): Promise<EdBuffer>;
    selected(): string;
    isList(buffer: EdBuffer): boolean;
    state(buffer: EdBuffer): EdAgentSessionState;
    onChange(buffer: EdBuffer, fn: (state: EdAgentSessionState) => void): () => void;
    target(handle: SchemeValue): { sid: string; epoch: number };
    /* signals that the session HANDLE showed was replaced or closed since WHEN, so nothing was sent */
    still(handle: SchemeValue, when: string): void;
    /* a check that signals once the command's frame no longer has the keyboard */
    inFrame(): () => void;
    isRow(handle: SchemeValue): boolean;
    /* the session a list ROW stands for that is only reported to the hub */
    reported(row: SchemeValue): { id: string; name: string } | false;
    /* what the owner knows of a list ROW's agent beyond the list */
    more(row: SchemeValue): Promise<unknown>;
  };
  aiRewriteDiff(name: string, old: string, proposed: string, offset: number): string;
  aiRewritePreview(patch: string, name?: string, review?: boolean): { key(k: string): boolean; close(): void };
  /* the lexer's source, for the workers */
  LEX_SOURCE: string;
  /* the file store: the host's files, or its storage */
  Store: {
    revision(n: string): number;
    get(n: string): string | null;
    set(n: string, v: string, format?: EdFileFormat): boolean;
    del(n: string): void;
    list(): string[];
    savedName(key: string): string | null;
  };
  /* buffers */
  Buffer: EdBufferConstructor;
  Keymap: EdKeymapConstructor;
  PREFIX: symbol;
  C: EdLexClasses;
  SENTINEL: string;
  getBuffer(name: string): EdBuffer | null;
  getBufferCreate(name: string): EdBuffer;
  trackBufferRow(b: EdBuffer, win: EdWindow, start: number, end: number): () => boolean;
  /* Allocate, but do not register, a buffer with a checked fresh display name. */
  freshBuffer(name: string): EdBuffer;
  makeFenceExcerpt(source: EdBuffer, pos: number, name: string): EdBuffer;
  makeExcerptList(name: string, pieces: EdExcerptPiece[]): EdBuffer;
  makeTanglePreview(note: EdBuffer, base: string, target: string): EdBuffer;
  tangleOrigin(view: EdBuffer, p: number): { source: EdBuffer; pos: number } | null;
  listOccurrence(b: EdBuffer): EdListOccurrence | null;
  captureListTarget(b: EdBuffer, exactPoint?: boolean): (() => boolean) | null;
  captureListWindow(b: EdBuffer): () => boolean;
  focusListSide(b: EdBuffer, side: 'left' | 'right'): void;
  applyCheckedListOps(b: EdBuffer, ops: EdEditOp[], validate: () => void): void;
  openListCursorDraft(b: EdBuffer, initial: EdCursorPosition[]): EdListCursorDraft;
  listLanguageDisplay(b: EdBuffer): EdBuffer | null;
  failedTextWrite(b: EdBuffer): void;
  readListLanguage<T>(display: EdBuffer, f: (reader: EdBuffer, toDisplay: (p: number) => number) => T): T | null;
  resolveListLineRange(b: EdBuffer, resolve: EdListLineRangeResolver, requested?: readonly [number, number]): [number, number] | null;
  planListFenceOps(display: EdBuffer, reader: EdBuffer, ops: EdEditOp[]): { ops: EdEditOp[]; point(p: number): number };
  checkListSave(b: EdBuffer): void;
  excerptSourceToken(source: EdBuffer): number;
  observeFence(source: EdBuffer, bounds: EdFenceBody, changed: (view: EdBuffer, available: boolean) => void): EdBuffer;
  inputGeneration(): number;
  /** The device key that started this command, taken once; undefined after any other start or a change of input target. */
  takeFreshKey(): EdFreshKey | undefined;
  releaseExcerpt(b: EdBuffer): void;
  releaseBufferReferences(b: EdBuffer): void;
  excerptBounds(b: EdBuffer): EdFenceBody | null;
  captureFenceTarget(): (() => boolean) | null;
  afterTextPublication(b: EdBuffer, f: () => void): void;
  afterMappedEdit(b: EdBuffer, publish: () => void): void;
  invalidateInputTarget(): void;
  visibleTextRows(w: EdWindow): EdVisibleSpan[][];
  appendVisibleSpan(row: EdVisibleSpan[], start: number, end: number, eol?: boolean): void;
  excerptPoint(b: EdBuffer, sourcePos: number): number | null;
  excerptSourcePoint(b: EdBuffer, logicalPos: number): number | null;
  fenceBodyContainsPoint(source: EdBuffer, bounds: EdFenceBody, sourcePos: number): boolean;
  inlineSource(b: EdBuffer): EdBuffer | null;
  displayedColumn(b: EdBuffer): number;
  pointAtDisplayedColumn(b: EdBuffer, column: number): number;
  checkExcerptSave(b: EdBuffer): void;
  syncExcerpt(b: EdBuffer, oldRange: EdTextViewRange | null, range: EdTextViewRange | null, ops: EdAppliedOp[] | null): void;
  toBuffer(x: SchemeValue): EdBuffer;
  bufferLive(b: EdBuffer): boolean;
  checkHookLeft(b: EdBuffer): void;
  registerBuffer(b: EdBuffer): void;
  unregisterBuffer(b: EdBuffer): void;
  resetBuffers(next: EdBuffer[]): void;
  setWindowBuffer(b: EdBuffer, w?: EdWindow | null): void;
  buryBuffer(b: EdBuffer): void;
  otherBuffer(): EdBuffer;
  checkRO(b: EdBuffer): void;
  checkWritableText(b: EdBuffer, s: number, e: number): void;
  UNDO_INSIDE: string;
  insertText(b: EdBuffer, s: string): void;
  yankText(s: string): void;
  deleteText(b: EdBuffer, s: number, e: number): string;
  replaceText(b: EdBuffer, s: number, e: number, str: string): void;
  resetLocalText(b: EdBuffer, rope: Rope): void;
  restrictBuffer(b: EdBuffer, start?: number, end?: number): void;
  revealFold(b: EdBuffer, pos: number): boolean;
  clampPoint(b: EdBuffer, p: number): number;
  validTextFace(name: string): boolean;
  getTextProperty(b: EdBuffer, p: number, name: string): SchemeValue;
  setTextProperty(b: EdBuffer, s: number, e: number, name: string, value: SchemeValue, remove: boolean): boolean;
  shiftTextSpans(spans: EdTextSpan[], pos: number, del: number, ins: number): void;
  takeDiskText(b: EdBuffer, text: string): boolean;
  revertDiskFile(b: EdBuffer, file: EdDecodedFile | EdLocalFileSnapshot | { text: string }): boolean;
  installDiskFile(b: EdBuffer, file: EdDecodedFile | EdLocalFileSnapshot, beforeNotify?: () => void): void;
  fileNotice(b: EdBuffer): string | null;
  applyBackgroundEdit(b: EdBuffer, start: number, end: number, text: string): void;
  applyBackgroundEdits(b: EdBuffer, ops: EdEditOp[]): void;
  spanOf(b: EdBuffer, old: number): { pre: number; suf: number } | null;
  changedSince(b: EdBuffer, ver: number): boolean;
  installLex(b: EdBuffer, ver: number, cls: Uint8Array | number[], d: unknown, dialect: string): void;
  metrics(w: EdWindow): EdMetrics;
  /* text helpers: T is a string or a rope */
  bol(t: EdPhysicalText, p: number): number;
  eol(t: EdPhysicalText, p: number): number;
  textChanges(edits: readonly (EdLogEntry | EdAppliedOp)[], first?: number): EdChangedSpan[];
  changedRows(r: EdPhysicalText, spans: EdChangedSpan[]): EdChangedSpan[];
  physicalContentEnd(t: EdPhysicalText, eol: number): number;
  lineNo(t: EdText, p: number): number;
  column(t: EdPhysicalText, p: number): number;
  posAtColumn(t: EdPhysicalText, ls: number, col: number): number;
  lastLineStart(t: EdText): number;
  lineStartOf(t: EdText, n: number): number;
  lex(t: string, info?: { dirty: boolean }, dialect?: string): Uint8Array;
  lexOf(b: EdBuffer, soft?: boolean): Uint8Array | number[] | null;
  /* outside Lisp: the classes of a programming language's buffer B (C.STR in a string, C.CMT in a comment,
     C.PLAIN in code) by its mode's quotes and the comment syntax LINE OPEN CLOSE, kept for B's version */
  codeLexOf(b: EdBuffer, line: string | null, open: string | null, close: string | null): Uint8Array;
  markDocstrings(t: string, cls: Uint8Array, from?: number, to?: number, base?: number, dialect?: string): Uint8Array;
  forwardSexp(t: EdText, cls: ArrayLike<number>, p: number, hi?: number, lo?: number): number | null;
  backwardSexp(t: EdText, cls: ArrayLike<number>, p: number, lo?: number, hi?: number): number | null;
  upList(t: EdText, cls: ArrayLike<number>, p: number, lo?: number): number | null;
  matchParen(t: EdText, cls: ArrayLike<number>, k: number): number | null;
  /* Lisp brackets: the string holding the character at K as [start, end, closed]; whether P is in a string, in a
     comment, or K a backslash that escapes the next character */
  stringAt(t: EdText, cls: ArrayLike<number>, k: number): [number, number, boolean] | null;
  inStringAt(t: EdText, cls: ArrayLike<number>, p: number): boolean;
  inCommentAt(t: EdText, cls: ArrayLike<number>, p: number): boolean;
  escapingAt(t: EdText, cls: ArrayLike<number>, k: number): boolean;
  /* list motions: a position, or null where Emacs's scan-lists would signal */
  scanSyntax(b: EdBuffer, kind: 'sexp' | 'enclosing-list' | 'list-entry' | 'list' | 'defun-start', p: number, dir: 1 | -1): number | null;
  upListForward(t: EdText, cls: ArrayLike<number>, p: number): number | null;
  downList(t: EdText, cls: ArrayLike<number>, p: number): number | null;
  backwardDownList(t: EdText, cls: ArrayLike<number>, p: number): number | null;
  nextListStart(t: EdText, cls: ArrayLike<number>, p: number): number | null;
  prevListEnd(t: EdText, cls: ArrayLike<number>, p: number): number | null;
  /* the line start of the top-level form at or before P, or after P; -1 for none */
  defunBefore(t: EdText, cls: ArrayLike<number>, p: number): number;
  defunAfter(t: EdText, cls: ArrayLike<number>, p: number): number;
  balancedLisp(s: string, closed?: boolean, dialect?: string): boolean;
  /* the span an edit of FROM..TO is judged on, null when it was not balanced */
  balanceSpan(t: EdText, cls: ArrayLike<number>, from: number, to: number, dialect?: string): [number, number] | null;
  keepsBalance(t: EdText, cls: ArrayLike<number>, span: [number, number], from: number, to: number, text: string, dialect?: string): boolean;
  indentLine(b: EdBuffer): void;
  /* null inside a string: leave the line alone */
  lispIndentFor(t: EdText, cls: ArrayLike<number>, ls: number, dialect?: string): number | null;
  lispIndentEdits(b: EdBuffer, from: number, to: number): [number, number, string][];
  isLisp(b: EdBuffer): boolean;
  /* the buffer's Lisp dialect by its major mode, or null in a buffer of no Lisp */
  lispDialect(b: EdBuffer): 'scheme' | 'elisp' | 'cl' | 'clojure' | null;
  /* each dialect's defining words (define, defun, defn ...) */
  lispDefiners: Record<string, string[]>;
  /* scheme-mode's indent methods by head: N distinguished arguments, defun, or let (a named let has two) */
  schemeIndent: Map<string, number | 'defun' | 'let'>;
  modeFor(name: string): string;
  MODE_NAMES: Record<string, string>;
  /* keys */
  normKey(k: string): string;
  kbd(s: string): string;
  defineKey(km: EdKeymap, keys: string, def: EdBinding): void;
  lookupIn(km: EdKeymap, parts: string[]): EdBinding | undefined;
  lookupKey(seq: string, b?: EdBuffer): EdBinding | undefined;
  lookupWith(maps: EdKeymap[], seq: string): EdBinding | undefined;
  activeMaps(b: EdBuffer): EdKeymap[];
  whereIs(cmd: SchemeValue, maps?: EdKeymap[]): string[];
  keyName(e: EdKeyEvent): string | null;
  keyChar(k: string): string | null;
  selfInsertable(k: string): boolean;
  message(s: string): void;
  appendMessages(text: string, linePrefix?: string): EdBuffer;
  ding(): void;
  reportError(e: unknown): void;
  userErrorInFrame(frame: EdFrameState, message: string, condition?: string): never;
  errorText(e: unknown): string;
  quietQuit(): never;
  QUIET: SchemeSym;
  /* The job registry intercepts C-g while an interactive job wait is pending. */
  feedKey(k: string, deviceInput?: boolean, frame?: EdFrame | null, keyboard?: boolean): void;
  confirmationToken(frame: EdFrame | null): object | undefined;
  keyboardEx: { command: SchemeValue; run(discard: EdKeyboardDiscard): Promise<SchemeValue> };
  closeDiscardBuffer(b: EdBuffer, check: () => void, onCancel: EdLifecycleContext['onCancel'],
    debuggerClosed?: () => void): SchemeValue | Promise<SchemeValue>;
  captureExitDrafts(): () => void;
  quitProgram(code: number, check: () => void): SchemeValue | Promise<SchemeValue>;
  feedClipboardCommand(command: EdQueuedClipboardCommand): void;
  unreadKeys(keys: string[], real?: boolean): void;
  replayMacro(keys: string[], count: number): void;
  captureKeyOrigin(): () => boolean;
  withKeyOrigin<T>(read: () => Promise<T>): Promise<T>;
  wakeInput(): void;
  flushReplay(): void;
  /* Make the undo step of an insertion in B that ended without a command there. */
  finishInsertionUndo(b: EdBuffer): void;
  /* AS from startKeyRead, when the read began earlier; HIDE takes its prompt down if another reader displaces it. */
  nextKey(opts?: { as?: EdKeyReaderClass; hide?: () => void; raw?: boolean; sentinel?: boolean; input?: () => boolean }): Promise<string>;
  /* Begin a key read, before showing its prompt: refused if it may not read now; a guest it displaces goes first. */
  startKeyRead(as?: EdKeyReaderClass): EdKeyReaderClass;
  /* The same for a new question. A live evaluation has to wait for the command loop first (keyTurn). */
  askKeys(): EdKeyReaderClass | Promise<EdKeyReaderClass>;
  keyTurn(): EdKeyTurn | null;
  allowKeyTurns(thread: SchemeThreadState): void;
  keyTurnSlice(thread: SchemeThreadState): (waits: boolean) => void;
  endKeyTurn(thread: SchemeThreadState): void;
  /* the minibuffer */
  readMini(prompt: string, initial?: string, completer?: EdCompleter | null, opts?: EdMiniOpts): Promise<string>;
  exitMini(inputOnly?: boolean): void;
  abortMini(): void;
  completeMini(): void;
  historyMove(d: number): void;
  miniCandidates(): string[];
  refreshMini(): void;
  miniMove(d: number, cycle?: boolean): void;
  miniInsert(): void;
  histories: Map<string, string[]>;
  historyFor(kind?: string): string[];
  prescient: EdPrescientState & { save: ((kind: string, key: string) => void) | null; bump(state: EdPrescientState, kind: string, key: string): void; limit: number };
  annotateCommand(name: string): string;
  annotateFunction(name: string): string;
  annotateVariable(name: string): string;
  annotateBuffer(name: string): string;
  annotateFile(name: string): string;
  readKeySeq(prompt: string): Promise<string>;
  readChar(prompt?: string, cancel?: EdPromptCancel, choices?: readonly (readonly [string, string])[], validate?: () => void, freshInputOnly?: boolean, reader?: EdKeyReaderClass): Promise<SchemeChar>;
  commandNames(): string[];
  functionNames(): string[];
  variableNames(): string[];
  bufferNames(): string[];
  isCommand(x: SchemeValue): boolean;
  /* commands */
  prefixNumeric(p: SchemeValue): number;
  specArgs(spec: string): Promise<SchemeValue[]>;
  /* handlers for <code> items of an interactive spec */
  specCodes: Record<string, () => Promise<SchemeValue[]>>;
  callInteractively(cmd: SchemeValue): Promise<SchemeValue>;
  callWithEditorIO(proc: SchemeValue, args: SchemeValue[], owner?: 'background'): Promise<SchemeValue>;
  blockingEditorPrimitive(name: string, args: string, doc: string, run: (args: SchemeValue[]) => Promise<SchemeValue>): SchemeProcedure;
  /* Yield a foreground CPU slice to host input, then check for C-g immediately before resuming. */
  yieldCommand(): Promise<void>;
  takeCommandInterrupt(state: SchemeThreadState): SchemeError | undefined;
  firstChange(r: Rope, s: number, old: string, now: string): number;
  undoPoint(b: EdBuffer, origin: number | undefined, change: number, s: number, e: number): number;
  undoStep(b: EdBuffer, macros?: boolean): unknown;
  markSaved(b: EdBuffer): void;
  captureSaveRevision(b: EdBuffer): (clearModified: boolean) => void;
  atSavedRevision(b: EdBuffer): boolean;
  invalidateSaved(b: EdBuffer): void;
  clearUndo(b: EdBuffer): void;
  clearEditLog(b: EdBuffer): void;
  recordUndo(b: EdBuffer, before: EdSnap, coalesce: boolean): void;
  flushPendingUndo(b: EdBuffer): void;
  redoStep(b: EdBuffer, branch?: number, macros?: boolean): unknown;
  snap(b: EdBuffer): EdSnap;
  runCommand(def: SchemeValue, keys?: string): Promise<void>;
  runSelectedCommand(def: SchemeValue): Promise<unknown>;
  runInlineCommand(def: SchemeValue): Promise<unknown> | null;
  dispatch(k: string): Promise<void>;
  commandLoop(): Promise<void>;
  executeKeys(keys: string | string[]): Promise<void>;
  searchPaint: WeakMap<EdWindow, EdSearchPaint>;
  searchPreviewPaint: WeakMap<EdWindow, EdSearchPaint>;
  /* redisplay */
  render(): void;
  /* the lines, or their HTML joined when neither lines nor runs are wanted */
  renderBuffer(b: EdBuffer, o: EdRenderOpts & { runs: true }): EdRenderedLines;
  renderBuffer(b: EdBuffer, o: EdRenderOpts): EdRenderedLines | string;
  posFromPoint(x: number, y: number, w: EdWindow, pointGlyph?: boolean): number | null;
  windowAt(x: number, y: number): EdWindow | null;
  lineHeight(): number;
  /** The next key, if it is one typed again (a count, ., a macro) and already known. */
  nextReplayedKey(): string | undefined;
  whenIdle(): Promise<void>;
  frameRender(): void;
  windowState(w: EdWindow): EdWindowState;
  scrollStart(w: EdWindow, b: EdBuffer, ptLine: number, rows: number, selected: boolean): number;
  modelineFields(w: EdWindow, st: EdWindowState, ptLine: number): EdModelineFields;
  miniView(): EdMiniView;
  echoView(look: EdLook): { text: string; which: boolean };
  percent(w: EdWindow): string;
  foldsOf(b: EdBuffer): EdFold[] | null;
  onScroll(w: EdWindow): void;
  scrollWindow(w: EdWindow, lines: number): void;
  /* lines of a buffer, and shown lines (folds hide some) */
  lineIndex(b: EdBuffer): number[];
  lineNoB(b: EdBuffer, p: number): number;
  lineStartB(b: EdBuffer, n: number): number;
  lineCountB(b: EdBuffer): number;
  foldAt(folds: EdFold[], ls: number): EdFold | null;
  vLineNo(b: EdBuffer, p: number): number;
  vLineStart(b: EdBuffer, n: number): number;
  vLineCount(b: EdBuffer): number;
  publishClosedFolds(b: EdBuffer, closed: EdFold[]): void;
  windowRows(w: EdWindow): number;
  ensureWindowDom(): void;
  /* windows */
  Window: EdWindowConstructor;
  Split: EdSplitConstructor;
  windowList(): EdWindow[];
  quitLeavesWindow(w: EdWindow): boolean;
  displayRoot(frame?: EdFrameState): EdWindowNode | null;
  setWindowPreview(window: EdWindow | null): void;
  selectWindow(w: EdWindow, keepPoint?: boolean): void;
  splitWindow(w: EdWindow | null, dir: string, size?: number): EdWindow;
  exchangeWindows(a: EdWindow, b: EdWindow): void;
  moveWindowToEdge(w: EdWindow, dir: 'h' | 'v', first: boolean): void;
  deleteWindow(w: EdWindow, checkpoint?: boolean): void;
  discardWindowState(w: EdWindow): void;
  deleteOtherWindows(w: EdWindow): void;
  wholeGap(b: EdBuffer, gap: number): number;
  viewStart(w: EdWindow): number;
  restoreViewStart(w: EdWindow, gap: number): void;
  bufferHandle(b: EdBuffer): EdBufferHandle;
  winConfig(f: EdFrameState): EdWinConfig;
  saveWinConfig(): void;
  windowFor(b: EdBuffer): EdWindow | null;
  popToBuffer(b: EdBuffer, select?: boolean): EdWindow;
  leaves(node: EdWindowNode | null, out?: EdWindow[]): EdWindow[];
  readonly queueLength: number;
  runCallback<T>(fn: () => T): T | undefined;
  deferCommand(fn: () => void | Promise<void>): void;
  runTimer(fn: () => void): boolean;
  readonly timerActive: boolean;
  /** Whether the step that edits belong to now is that of a command, not of a timer or a callback. */
  readonly inCommand: boolean;

  /* set by editor-prims.ts */
  boot(opts?: { host?: EdHost; frame?: EdFrame; served?: boolean; deferUserInit?: boolean; deferScratchMode?: boolean }): void;
  prepareBrowserConfig(): Promise<void>;
  loadDeferredConfig(): void;
  /* what went wrong in the files read at boot, one message each */
  bootErrors: string[];
  loadUserInit(): string | null;
  applyInitialScratchOptions(): void;
  finishStartup(): void;
  setLeaderKey(name: string): string;
  fileLabel(name: string): string;
  browserFilePath(name: string, buffer?: EdBuffer): string | null;
  fileStoreLabel(buffer: EdBuffer): string;
  visit(name: string, display?: boolean, background?: boolean): EdBuffer | null | Promise<EdBuffer | null | false>;
  openLocalFile(name: string, display: boolean, read: (file: string) => EdDecodedFile | EdLocalFileSnapshot | string | null, background?: boolean, coding?: EdFileCoding, listed?: boolean, checked?: EdCheckedLocalVisit): EdBuffer | null;
  openLocalFile(name: string, display: boolean, read?: undefined, background?: boolean, coding?: EdFileCoding, listed?: boolean, checked?: EdCheckedLocalVisit): EdBuffer | null | Promise<EdBuffer | null>;
  saveLocalFile(b: EdBuffer, ensureFinalNewline?: boolean): void | Promise<unknown>;
  /* Open without holding the interactive command loop. */
  visitInBackground(name: string): EdBuffer | null | Promise<EdBuffer | null | false>;
  beginFileVisit(display: boolean, background: boolean): { origin: EdBuffer | undefined; current(): boolean };
  /* Install an accepted baseline. A stamp alone can report changes but cannot authorize a checked write. */
  noteDisk(b: EdBuffer, stamp?: string | null, revision?: EdWritableDiskRevision): void;
  /* Follow an intentional local rename without accepting any new bytes. */
  retargetLocalFile(b: EdBuffer, file: string): void;
  diskStamp(file: string): string | null | undefined;
  looksAt(path: string): boolean;
  armPoll(): void;
  yesOrNo(prompt: string, validate?: () => void, freshInputOnly?: boolean, cancel?: EdPromptCancel): Promise<boolean>;
  servedName(id: string): string;
  symProp(sym: SchemeValue, name: string): SchemeValue;
  adviceOf(name: string): { how: string; fn: SchemeValue; name: string | null | undefined }[];
  defineMinorMode(...args: unknown[]): unknown;
  switchMajorMode(b: EdBuffer, mode: string): void;
  /* Load the visited mode if needed, and turn it on when it derives from prog-mode. */
  turnOnVisitedMode(b: EdBuffer): void;
  runFileVisitHooks(b: EdBuffer): void;
  /* set by stack.ts: read the persistent tables (recentf, savehist...) from storage again */
  reloadPersistent(): void;
  /* set by sync.ts */
  sync: EdSyncApi;
  bootFrame(): void;
  bootServed(opts?: { sources?: Record<string, string>; transport?: () => EdTransport; device?: string; cid?: string; pending?: unknown; deferScratchMode?: boolean }): Promise<EdSyncApi>;
  /* set by display.ts */
  display: EdDisplayApi;
  /* set by proc.ts */
  proc: EdProcApi;
  /* set by proc.ts: TARGET in the desktop's application, through the host; null when it is on its way, else
     why not (refused while the image replays, and by the host's checks) */
  openUrl(target: string, opts?: { confirmed?: boolean }): string | null;
  /* set by compile.ts */
  compile: EdCompileApi;
  grepEdits: {
    prepare(buffer: EdBuffer, ctx: EdLifecycleContext): Promise<EdLifecycleAction>;
    publish(frame: EdFrameState, dir: string | null, rows: readonly EdGrepProjectRow[]): EdBuffer;
  };
  /* set by syntax.ts */
  syntax: EdSyntaxApi;
  /* set by lsp.ts */
  lsp: EdLspApi;
  languageDocument(pin: EdLanguageDocument): SchemeValue;
}

/* ---------- editor: compile (compile.ts) ---------- */

/* Structured hits carry source authority separately from their escaped display. */
interface EdGrepRow {
  line: number; prefix: string; file: string; n: number; text: string; eol?: string;
  raw?: boolean; proof?: EdGrepEditProof;
}
interface EdGrepProjectRow {
  file: string; label: string; n: number; col: number | null; text: string; eol?: string;
  raw?: boolean; proof: EdGrepEditProof;
}

/* A compilation: its command, the directory it runs in (null: where the program runs), its buffer, its exit
   (after all of its output is in the buffer), and kill (INT unless told), false once it has ended or another
   compilation replaced it. A grep is one too, in *grep*. */
interface EdCompilation {
  command: string;
  dir: string | null;
  buffer: EdBuffer;
  exit: Promise<EdProcExit>;
  kill(signal?: EdProcSignal): boolean;
}
interface EdCompileApi {
  /* run the shell line COMMAND in DIR (absent: the project of the current buffer) into *compilation* */
  start(command: string, dir?: string | null): Promise<EdCompilation>;
  /* the last command again, in its directory */
  recompile(): Promise<EdCompilation>;
  running(): boolean;
  /* Literal supported rg commands provide structured, editable results. Other shell commands produce
     read-only navigation output. regrep repeats this frame's unchanged, selected grep output in its
     checked directory. grepping reports whether this frame has a running grep. */
  grep(command: string, dir?: string | null): Promise<EdCompilation>;
  regrep(): Promise<EdCompilation>;
  grepping(): boolean;
  /* the places errors name in TEXT (lines of output), as [FILE LINE COLUMN MESSAGE UNIT], relative names taken from
     DIR; what the error list of a compilation is made of. UNIT is 'screen' (gcc's display columns), 'utf-16'
     (tsc's), 'byte' (nix's UTF-8 bytes) or null (characters). */
  errors(text: string, dir: string | null): [string, number, number | null, string | null, 'screen' | 'utf-16' | 'byte' | null][];
  /* buffer B's directory, where a grep from it runs; null with no file system */
  directory(b: EdBuffer): string | null;
}

/* ---------- editor: child processes for the core's TypeScript (proc.ts) ---------- */

/* Ed.proc.spawn's options: the host's, and a function for each of output and error as they come. */
interface EdProcOptions extends EdProcSpawnOptions {
  onOut?(text: string): void;
  onErr?(text: string): void;
}
/* A running child: its input, signals, and exit after output. With waitGroup, a true groupComplete
   receipt means no member of its supervised process group still runs or holds files. */
interface EdProc {
  readonly id: number;
  readonly argv: string[];
  write(text: string): boolean;
  closeStdin(): void;
  kill(signal?: EdProcSignal): boolean;
  /** Held launches only. True after this helper acknowledges its private launch record. */
  readonly prepared?: Promise<boolean>;
  readonly exit: Promise<EdProcExit>;
}
/* What Ed.proc.run gives back: the exit, and all of the output and error. */
interface EdProcResult extends EdProcExit {
  out: string;
  err: string;
}
interface EdReviewedAiLaunch {
  approve(cancel: EdPromptCancel): Promise<boolean>;
  start(output: { onOut(text: string): void; onErr(text: string): void }): EdProc | 'not-approved' | 'launch-changed' | 'launch-failed';
}
interface EdProcApi {
  /* true where a child can start now: in the desktop program, and not while the image replays */
  available(): boolean;
  /* why no child can start now (a web frame, a host with none, the image replaying), or null */
  refusal(): string | null;
  spawn(argv: string[], opts?: EdProcOptions): EdProc;
  run(argv: string[], opts?: EdProcSpawnOptions & { input?: string }): Promise<EdProcResult>;
  reviewedAiLaunchAvailable(): boolean;
  reviewedAiLaunch(launch: EdAiLaunch, stdin: string | null, alive: () => boolean, relay: boolean): EdReviewedAiLaunch;
  /* the environment changes a child run in DIR gets: what direnv exports for an allowed .envrc above it; C-g
     stops the wait and direnv, unless QUIT is false. CANCEL owns a private cancellable lookup. */
  envFor(dir: string, opts?: EdEnvOptions): Promise<Record<string, string | null>>;
  projectTrusted(dir: string): boolean;
  requestProjectTrust(dir: string, command?: number): Promise<boolean>;
  toolFor(argv: string[], dir: string, opts?: { interactive?: boolean; quit?: boolean; requireTrust?: boolean }): Promise<{
    argv: string[]; env: Record<string, string | null>; clearEnv: boolean;
  }>;
  /* run FN as the image's replay (sync.ts): no child starts in it, nor before the next turn of the loop */
  replay<T>(fn: () => T): T;
  /* true while the image replays (inside replay, and until the loop's next turn) */
  replaying(): boolean;
}

interface EdSchemeRequest {
  text: string;
  buf?: EdBuffer;
  start?: number;
  step?: boolean;
  retainResult?: boolean;
  output?: (text: string) => void;
  onResult: (result: EdSchemeResult) => void;
}
interface EdSchemeResult {
  value?: SchemeValue;
  printed?: string;
  error?: string;
  quit?: boolean;
  inspect?: () => void;
  release?: () => void;
  debug?: () => void;
}
interface EdSchemeLocation { file: string | null; line: number; col?: number; end?: number; binding?: SchemeSourceBinding }
interface EdDebugFact { fields: (string | number | boolean)[]; children?: () => Iterable<EdDebugFact> }
interface EdDebugFrame {
  index: number; name: string; loc: EdSchemeLocation | null; paused: boolean;
  locals: () => Iterable<EdDebugFact>;
}
interface EdDebugRows { text: string; point: number; rows: Map<number, number> }
interface EdInspectorRows extends EdDebugRows {
  /** Zero-based character offset of the host warning row, if present. */
  warning?: number;
}
interface EdSchemeDevelopment {
  duringDebugLayout<T>(run: () => T): T;
  readonly aproposLimit: number;
  aproposText(pattern: string, rows: Iterable<string[]>, count?: number): string;
  withDebugPage<T>(rows: Iterable<EdDebugFact>, render: (handle: SchemeValue) => T, check: () => void): T;
  debugLocal(name: string, value: SchemeValue, limit: number): EdDebugFact;
  debugLines(value: SchemeValue, count: number): string[];
  renderDebugFrames(style: 'local' | 'daemon', header: string, frames: Iterable<EdDebugFrame>,
    decorate: (handle: SchemeValue) => SchemeValue, check: () => void): EdDebugRows;
  renderInspector(style: 'local' | 'daemon', title: string, depth: number, page: number, more: boolean,
    parts: readonly [string, SchemeValue][], line: string, check: () => void,
    call: (name: string, ...args: SchemeValue[]) => SchemeValue, explicit?: boolean, partsExhausted?: boolean): EdInspectorRows;
  evaluate(req: EdSchemeRequest): boolean;
  callLocally(proc: SchemeProcedure, args: SchemeValue[]): Promise<SchemeValue>;
  interrupt(): boolean;
  stopCommand(def: SchemeValue): string | undefined;
  send?: (req: Pick<EdSchemeRequest, 'text' | 'buf' | 'start'>) => void;
  remoteEvaluate?: (req: EdSchemeRequest) => boolean;
  remoteInterrupt?: () => boolean;
  recordDefinitions?: (forms: SchemeValue[], req: EdSchemeRequest) => void;
  highlight(loc: EdSchemeLocation | null): void;
  sourceOrigin(buf: EdBuffer, offset: number, text: string): EdSchemeLocation;
  visitDebugSource(loc: EdSchemeLocation | null, check?: () => void): Promise<boolean>;
  visitDefinition(loc: EdSchemeLocation): Promise<boolean>;
}
declare var EdSchemeDev: EdSchemeDevelopment;

/* ---------- editor: edwind's client (sync.ts) ---------- */

/* A WebSocket-shaped transport (the page's WebSocket, native main.ts's socket). */
interface EdTransport {
  readonly owner?: string;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  readyState?: number;
  send?(s: string): void;
  close?(): void;
}
/* A reply from edwind: a value, or an error with its condition and report. */
interface EdServerReply {
  value?: unknown;
  error?: { condition: string; report: string; [field: string]: unknown };
  [field: string]: unknown;
}
interface EdSyncApi {
  state: 'offline' | 'connecting' | 'online' | string;
  started: boolean;
  ready: boolean;
  cid: string | null;
  device: string | null;
  buffers: Map<string, EdBuffer>;
  calls: Map<unknown, unknown>;
  start(opts?: { transport?: () => EdTransport; device?: string; cid?: string }): void;
  open(id: string, opts?: { create?: boolean; boundedBytes?: number; incarnation?: string; register?: EdRegisterCancel }): Promise<EdBuffer | null>;
  visit(id: string, display?: boolean, background?: boolean, options?: { existingOnly: true }): EdBuffer | null | Promise<EdBuffer | false>;
  close(id: string): unknown;
  shutdown(): void;
  call(opts: { cmd?: string; form?: string; args?: unknown[]; buf?: string; ctx?: unknown; frame?: EdFrame | null; cancel?: EdPromptCancel }): Promise<EdServerReply>;
  waitForQueuedEdits(b: EdBuffer): boolean | Promise<boolean | 'timeout'>;
  /* FN is called on EV: 'state' with the new state, 'welcome' on receipt, 'tasks' when a task changed in brain. The result removes it. */
  on(ev: string, fn: (...args: unknown[]) => unknown): () => void;
  save(b: EdBuffer | string): Promise<EdServerReply>;
  openInNewDirectory(name: string): Promise<EdBuffer>;
  prepareSaveAs(b: EdBuffer, name: string, replace: boolean, frame: EdFrame | null, check: () => void):
    Promise<{ path: string; exists: boolean; commit(text?: string, newline?: boolean): Promise<EdServerReply> }>;
  prepareProjectionSave(b: EdBuffer): Promise<string>;
  saveProjection(b: EdBuffer, permit: string): Promise<void>;
  revert(b: EdBuffer | string, coding?: EdFileCoding): Promise<EdServerReply>;
  setFileCoding(b: EdBuffer | string | undefined, coding: EdFileCoding): Promise<EdServerReply>;
  anchorAdd(buf: EdBuffer | string, pos: number, label: string, id?: string): Promise<unknown>;
  anchorRemove(buf: EdBuffer | string, id: string): Promise<unknown>;
  refreshCandidates(...args: unknown[]): unknown;
  exportPending(): unknown;
  fromJSON(j: unknown): SchemeValue;
  writerColor(key: string): string;
  writerLabel(by: unknown): string;
  [field: string]: unknown;
}

/* ---------- host: EdHost (host-browser.ts, host-node.cts, native/js/host-native.ts) ----------
   What the core needs from where it runs. The browser host is a page, the Node host is edwind's and the
   tests' (headless), the native host is desktop Edwin's; members only some hosts have are optional. */

interface EdHostStorage {
  get(k: string): string | null;
  getFresh?(k: string): string | null;
  set(k: string, v: unknown): boolean;
  remove(k: string): void;
  keys(): string[];
  iterKeys?(): Iterable<string>;
  update?(k: string, update: (value: string | null) => string): void | Promise<void>;
  /* native: write the storage file now, open it (init) */
  flush?(): void;
  open?(file: string): void;
}
interface EdHostPage {
  getAttr(name: string): unknown;
  setAttr(name: string, v: unknown): void;
  getVar(name: string): string;
  setVar(name: string, v: unknown): void;
  prefersDark(): boolean;
  addStyle(id: string, css: string): void;
  onResize(f: () => void): void;
  onMedia(query: string, f: () => void): void;
  onFontsLoaded(f: () => void): void;
}
/* A file system the user edits directly (native): NAME is a path, relative to the directory edwin started in. */
/* What a name in a directory is, a final symbolic link not followed: target is a link's as written, and dir is
   set on a link that leads to a directory. mtime is in milliseconds, mode the permission bits. */
interface EdFileEntry {
  kind: 'dir' | 'file' | 'link' | 'other'; size: number; mtime: number; mode: number; target?: string; dir?: boolean;
  revision?: string; referent?: string; snapshot?: File; handle?: FileSystemHandle;
}
interface EdListedFile {
  parentIdentity: string; entryRevision: string; referent?: string;
  snapshot?: File;
  handle?: FileSystemHandle; parentHandle?: FileSystemHandle; size?: number; mtime?: number;
}
interface EdDirectoryContext { dir: string; served: boolean }
interface EdRemoteEntry extends EdFileEntry { name: string }
interface EdFileDeletion { deleted: boolean; identity: string }
type EdDiredOperation = 'copy' | 'rename' | 'delete';
interface EdRemoteHit { name: string; line: number; col: number; text: string; revision: string; edit?: EdGrepEditProof }
type EdProjectInventory = { truncated?: boolean; skippedNames?: number; skippedDirs?: number; root?: string; rootIdentity?: string };
type EdProjectScope = { kind: 'local' | 'served' | 'saved' | 'ssh' | 'browser'; root: string | null; discover?: boolean };
type EdProjectPublish = (names: string[], count: number, revisions?: string[]) => void;
interface EdLocalReadGuard { revision: string; root?: string; rootIdentity?: string; listed?: { parent: string; entry: string } }
interface EdListedRead {
  snapshot?: File;
  revision?: string; handle?: FileSystemHandle; parentIdentity?: string; parentHandle?: FileSystemHandle; size?: number; mtime?: number;
  root?: { path: string; identity: string; handle?: FileSystemDirectoryHandle };
}
interface EdRemoteFiles {
  isPath(path: string | null): path is `/ssh:${string}`;
  parent(path: string): string;
  pinDirectory(path: string): () => boolean;
  visit(path: string, display?: boolean, background?: boolean): Promise<EdBuffer> | null;
  visitListed?(path: string, expected: EdListedFile, register: EdRegisterCancel, check: () => void): Promise<EdBuffer>;
  exists(path: string): Promise<boolean>;
  verify(b: EdBuffer): Promise<boolean>;
  insertFile(b: EdBuffer, path: string): Promise<number>;
  writeRegion(path: string, b: EdBuffer, from: number, to: number): Promise<boolean>;
  list(dir: string | null, background?: boolean, register?: EdRegisterCancel, listed?: EdListedFile, query?: EdHostDirectoryQuery):
    Promise<EdHostDirectoryListing & { index?: Pick<EdRemoteEntry, 'name' | 'kind' | 'dir'>[];
      materialize?(names: string[], register?: EdRegisterCancel): Promise<EdRemoteEntry[]> }>;
  probe?(dir: string, name: string, parent: boolean, register?: EdRegisterCancel): Promise<{ dir: string; identity: string; entry: EdRemoteEntry }>;
  projectFiles(dir: string, publish: EdProjectPublish, register: EdRegisterCancel): Promise<EdProjectInventory>;
  preview(path: string, register?: (cancel: () => void) => void): Promise<string | null>;
  resolve(path: string, from?: string): Promise<{ dir: boolean; name: string }>;
  preflight(op: EdDiredOperation, src: string, dst: string | null, listed: EdListedFile, register: EdRegisterCancel): Promise<void>;
  remove(path: string, recursive: boolean): Promise<boolean>;
  removeAt(dir: string, identity: string, name: string, recursive: boolean, listed?: EdListedFile, register?: EdRegisterCancel): Promise<EdFileDeletion>;
  rename(src: string, dst: string, listed?: EdListedFile, register?: EdRegisterCancel): Promise<unknown>;
  copy(src: string, dst: string, listed?: EdListedFile, register?: EdRegisterCancel): Promise<unknown>;
  mkdir(path: string): Promise<unknown>;
  grep(dir: string, pattern: string, publish: (rows: EdRemoteHit[]) => void, register: EdRegisterCancel, editable?: boolean): Promise<void>;
  visitMatch(name: string, revision: string, register: EdRegisterCancel, check: () => void,
    commit: (b: EdBuffer, notify: () => void) => void, root: string): Promise<EdBuffer>;
}
type EdFileTreeIndexEntry = Pick<EdRemoteEntry, 'name' | 'kind' | 'dir'>;
interface EdTreeScanStatus { dir: string; identity: string; truncated: boolean }
interface EdTreeScan extends EdTreeScanStatus {
  index: EdFileTreeIndexEntry[]; version?: string;
  materialize(names: string[], register?: EdRegisterCancel): Promise<EdRemoteEntry[]>;
}
interface EdTreeProbe { dir: string; identity: string; entry: EdFileEntry | null }
type EdTreeReply<T, S> = (batch: T[] | null, status?: S, error?: string | null, truncated?: boolean) => void;
/* A host's directories, on absolute paths. list supplies the directory's identity and revision; removeAt
   refuses a stale listing and returns the resulting identity, with deleted false for a nonempty directory. */
interface EdHostTree {
  entry(path: string): EdFileEntry | null;
  scan?(dir: string, listed?: EdListedFile, spelling?: string, register?: EdRegisterCancel): Promise<EdTreeScan>;
  probe?(dir: string, name: string, register?: EdRegisterCancel): Promise<EdTreeProbe>;
  version?(dir: string, register?: EdRegisterCancel): Promise<string | undefined>;
  mtime?(dir: string, register?: EdRegisterCancel): Promise<number | null>;
  names(dir: string, limit?: number): string[];
  list?(dir: string, listed?: EdListedFile, spelling?: string, limit?: number): { names: string[]; identity: string | null };
  /* If true, readListed enforces the limit on the opened file and, with root, walks components
     without following links from the directory matching its Dired revision. */
  checkedListedReads?: true;
  readListed?(path: string, expected: EdListedFile, register: EdRegisterCancel, limit?: number,
    root?: { path: string; revision: string }): Promise<EdLocalFileSnapshot | EdLocalMissingFileSnapshot | null>;
  preflight(op: EdDiredOperation, src: string, dst: string | null, listed: EdListedFile): void;
  rename(src: string, dst: string, listed?: EdListedFile): void;
  copy(src: string, dst: string, listed?: EdListedFile): void;
  removeAt(dir: string, identity: string, name: string, recursive: boolean, listed?: EdListedFile): EdFileDeletion;
  mkdir(path: string): void;
}
type EdRegisterCancel = (cancel: () => void) => void;
/* Only a held launch reports preparation: 'ready' is the positive receipt. Exit is always last. */
type EdHostProcHandler = (kind: 'prepared' | 'out' | 'err' | 'exit', data: string | EdProcExit) => void;
/* An open directory owned by this process backend, never a Scheme value. */
interface EdCheckedCwd { path: string; id: number; valid(): boolean; revision?(): string | null; close(): void }
type EdEnvOptions = { quit?: boolean; cancel?: EdPromptCancel; checkedCwd?: never } |
  { cancel: EdPromptCancel; checkedCwd: EdCheckedCwd; quit?: never };
/* native: child processes (host-native.ts, over the natives of native/src/proc.rs). The core reaches them
   through Ed.proc only (proc.ts), which refuses what this does not. spawn throws when the child cannot run. */
interface EdHostProc {
  pinnedLaunches?: boolean;
  supportsStartGate?: boolean;
  openCwd?(path: string | null): EdCheckedCwd;
  environment?(key: string): string | null | undefined;
  executable?(path: string): string | null;
  spawn(argv: string[], opts: EdProcSpawnOptions, on: EdHostProcHandler): number;
  write(id: number, text: string): boolean;
  closeStdin(id: number): void;
  kill(id: number, signal?: EdProcSignal): boolean;
}
/* tree-sitter in the desktop program (host-native.ts over native/src/syntax.rs), trees by number: parse TEXT with
   the bundle's GRAMMAR (with WAIT its highlights are there at once), an edit of a tree's text (DEL code units at POS
   replaced by INS) and its reparse, the captures of the grammar's KIND query between two string indices (as synQuery
   gives them, MATCHES asking for the match of each), the nodes holding a range (expreg), free. The highlights
   captures may be those of before the last edits, at their places now, or none while a first parse goes on;
   Ed.syntax.changed is told when they are to be asked for again */
interface EdHostSyntax {
  parse(grammar: string, text: string, wait?: boolean): number;
  edit(tree: number, pos: number, del: number, ins: string): void;
  query(tree: number, kind: string, start: number, end: number, matches?: boolean): { names: string[]; captures: number[]; matches?: number[] };
  /* the named nodes holding START..END, innermost first, out to the root, each extent once: [start, end, ...] */
  nodes(tree: number, start: number, end: number): number[];
  free(tree: number): boolean;
}
interface EdSyntaxApi {
  /* B's syntax tree with GRAMMAR, kept in step with its text by its edit log: the tree's number, null when the
     host has no tree-sitter (a web frame, edwind) */
  tree(b: EdBuffer, grammar: string): number | null;
  /* the host has these trees anew: draw what was drawn from them again */
  changed(trees: number[]): void;
  /* Discard facts about B's current text when its reader changed without its version or edit log. */
  invalidate(b: EdBuffer): void;
  retire(b: EdBuffer): void;
  /* the grammar of the bundle that highlights MODE, null for none */
  grammarOf(mode: string): string | null;
  /* B's definitions from its grammar's tags query, in the order of the text (pos 0-based), for consult-imenu;
     null when there is no tree or no tags query, and the caller lists its own */
  imenu(b: EdBuffer): { name: string; kind: string; pos: number }[] | null;
  /* Complete tagged definition extents, start ascending and outer definitions first at the same start. */
  definitions(b: EdBuffer): [number, number][] | null;
  /* the extents of the named nodes of B's tree holding FROM..TO, innermost first, out to the root, as [start, end]
     pairs (0-based, end exclusive), for expreg; null when there is no tree */
  nodes(b: EdBuffer, from: number, to: number): [number, number][] | null;
  /* the leading blanks each line from the one holding FROM to the one holding TO should have by the grammar's
     indents query or the lexical Python rules (STARTS the lines' starts, null in WANT for a line the rules
     leave alone); null when B has no rules; HOW for Python's statement lines */
  indents(b: EdBuffer, from: number, to: number, how?: IndentHow, strict?: boolean): { starts: number[]; want: (string | null)[] } | null;
  /* re-indent those lines (the blank ones too when BLANKS): the number given blanks, null when B has no rules */
  indent(b: EdBuffer, from: number, to: number, blanks: boolean, how?: IndentHow): number | null;
  /* Color the visible overlap of a fenced block. PROJECT, if provided, lazily returns the logical
     code and its viewport bounds; otherwise color physical BODY..END as-is. */
  blockClasses(b: EdBuffer, lang: string, body: number, end: number, from: number, to: number,
    project?: () => { text: string; from: number; to: number }): { cls: Uint8Array; names: string[] } | null;
}
/* How Python's statement lines (an @offside grammar's) are indented: by default a line keeps its blanks where
   they are a level Python takes there; 'new', a line just opened, the likeliest level; 'cycle', TAB after TAB, the
   next level down. */
type IndentHow = 'new' | 'cycle';
interface EdReadCoding { coding: EdFileCoding; revision: string }
type EdLocalMissingFileSnapshot = { diskRevision: EdDiskMissingRevision };
type EdLocalDiskRead = EdDecodedFile & { revision?: string; diskRevision: EdDiskFileRevision };
interface EdCheckedLocalVisit {
  real?: string;
  existingOnly?: boolean; // An indexed location is not a request for a new file.
  fresh?: boolean;
  created?(b: EdBuffer, retire: () => void): void;
}
type EdLocalFileSnapshot = { rope: Rope; format: EdFileFormat; revision: string; diskStamp?: string; diskRevision?: EdDiskFileRevision };
/* One metadata-only observation: checked canonical spelling, polling stamp, no-follow entry
   revision and the regular referent's readForVisit revision. */
interface EdDiagnosticIdentity { real: string; stamp: string; entry: string; referent: string }
/* BYTES begin at START, a line's first byte, and END is where the last whole line ends. SIZE and IDENTITY are of the
   file they came from: another identity is another file. */
interface EdFileLines { bytes: Uint8Array; start: number; end: number; size: number; identity: string }
interface EdHostFiles {
  /* Only files handed over one by one: nothing else, no directory either, is said to exist. */
  handedOnly?: true;
  read(name: string): string | null;
  readDisk?(name: string, coding?: EdFileCoding, known?: EdReadCoding): (EdDecodedFile & { revision?: string }) | null;
  /* Bounded regular-file read. With EXPECTED, check the opened handle; revision and diskStamp
     in a successful snapshot must describe the file that supplied its bytes. */
  readForVisit?(name: string, register: EdRegisterCancel, coding?: EdFileCoding, known?: EdReadCoding, expected?: EdLocalReadGuard, maxBytes?: number): Promise<EdLocalFileSnapshot | EdLocalMissingFileSnapshot | null>;
  diagnosticIdentity?(path: string, register: EdRegisterCancel): Promise<EdDiagnosticIdentity | null>;
  readWithRevision?(name: string, coding?: EdFileCoding, known?: EdReadCoding, forExport?: boolean): EdLocalDiskRead | EdLocalMissingFileSnapshot;
  /* Bounded visit of a regular file, with byte accounting and save authority from the same read. */
  readForBoundedVisit?(name: string, maxBytes: number, followLinks: boolean): (EdLocalDiskRead & { bytes: number }) | null;
  /* With a reviewed export file, also verify that its replacement can retain ownership. */
  diskState?(name: string, forExport?: boolean, reviewed?: EdDiskFileRevision): EdDiskRevision;
  stateWriting?(root: string): boolean; // Whether another thread is writing Edwin's own state (settings, local history) under ROOT.
  entryIdentity?(name: string): string | null; // No-follow regular file, null if missing, error for a link or other entry.
  /* Read at most maxBytes from a regular file. Null only when missing; the final path must not be a link. */
  readRegular(name: string, maxBytes: number): string | null;
  /* Off-thread bounded no-follow read for metadata; missing, binary and UTF-16 return null. */
  readRegularTextAsync?(name: string, maxBytes: number): Promise<string | null>;
  /* The lines that begin in [FROM, FROM + maxBytes) and end there too, of a file that may be growing: undecoded, off
     thread, never through a link. The host of an edwind on another machine has none. */
  readRegularLines?(name: string, maxBytes: number, from: number): Promise<EdFileLines | null>;
  readRegularDisk?(name: string, maxBytes: number): (EdDecodedFile & { bytes: number }) | null;
  preview(name: string, register?: EdRegisterCancel): Promise<string | null>;
  readRegularBytes?(name: string, maxBytes: number): Uint8Array | null;
  write(name: string, text: string, format?: EdFileFormat): void;
  /* Verify expected at the write and return the revision of the object written, not a later pathname lookup. */
  writeChecked?(name: string, text: string, format: EdFileFormat | undefined, expected: EdWritableDiskRevision, allowReadOnly?: boolean, forExport?: boolean): EdDiskFileRevision;
  /* Translate raw OS path bytes, such as a search tool's base64-encoded path. */
  pathFromBytes?(bytes: Uint8Array): string | null;
  remove(name: string): void;
  list(): string[];
  projectFiles?(root: string | null, publish: EdProjectPublish, register: EdRegisterCancel, discover?: boolean, checked?: boolean, excluded?: string): Promise<EdProjectInventory | void>;
  resolve(name: string): string;
  label(path: string): string;
  truename(name: string): string;
  sameFile?(a: string, b: string): boolean;
  exists(name: string): boolean;
  readonly cwd: string;
  /* what tells two versions of a file apart (auto-revert: inode, modification time, size), null when there is no
     file; absent where nothing else writes the files */
  stamp?(name: string, directory?: boolean): string | null;
  /* the true names of the temporary directories, whose files are never looked at again (sops's decrypted copies) */
  readonly temp?: string[];
  /* Directory operations; absent where the files are not a tree. */
  tree?: EdHostTree;
}
interface EdApi {
  setFileVisitIdentity(buffer: EdBuffer, identity: string | null): void;
  fileVisitConflict(path: string, identity: string, except: EdBuffer | null): boolean;
  uncheckedFileVisitGeneration(): number;
  uncheckedFileVisits(): ReadonlySet<EdBuffer>;
}
interface EdHostDirectoryQuery { order: 'dired' | 'picker'; limit: number }
interface EdHostDirectoryPage {
  count: number;
  prefix: string;
  names(offset: number, limit: number, register?: EdRegisterCancel): Promise<{ name: string; dir: boolean }[]>;
  read(offset: number, limit: number, register?: EdRegisterCancel): Promise<EdRemoteEntry[]>;
  offset(name: string, directory?: boolean): Promise<number>;
}
interface EdHostDirectoryListing {
  dir: string;
  home: string;
  entries: (EdFileEntry & { name: string })[];
  identity: string;
  truncated?: boolean;
  page?: EdHostDirectoryPage;
}
/* The asynchronous file host: browser APIs acknowledge an actual disk write or transaction commit. */
interface EdHostAsyncFiles {
  resolve(name: string): string;
  checkTransferStore(src: string, dst: string): void;
  label(path: string): string;
  read(path: string, maxBytes?: number, expected?: EdListedRead): Promise<{ bytes: Uint8Array; revision: string } | null>;
  write(path: string, bytes: Uint8Array): Promise<string>;
  entry(path: string): Promise<(EdFileEntry & { revision?: string }) | null>;
  list(dir: string | null, listed?: EdListedFile, snapshots?: boolean, query?: EdHostDirectoryQuery,
    register?: EdRegisterCancel): Promise<EdHostDirectoryListing>;
  remove(path: string): Promise<void>;
  preflight(op: EdDiredOperation, src: string, dst: string | null): Promise<void>;
  removeAt(dir: string, identity: string, name: string, recursive: boolean, listed?: EdListedFile): Promise<EdFileDeletion>;
  rename(src: string, dst: string, listed?: EdListedFile): Promise<void>;
  copy(src: string, dst: string, listed?: EdListedFile): Promise<void>;
  mkdir(path: string): Promise<void>;
  pick(kind: 'file' | 'directory'): Promise<string | null>;
  supportsPicker(kind: 'file' | 'directory'): boolean;
}
/* The Node host's job table for the worker threads (host-node.cts). */
interface EdHostJobs {
  fns: Map<string, EdPoolJobFn>;
  localOnly: Set<string>;
}
interface EdProgramResult {
  status: 'exited' | 'missing' | 'timeout' | 'cancelled' | 'error';
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  stdoutInvalidUtf8?: boolean;
  stderrInvalidUtf8?: boolean;
  stdoutChunks?: string[];
  stdoutBytes?: number;
  sshCommitSent?: boolean;
  code?: number;
  stdout: string;
  stderr: string;
  error?: string;
}
interface EdHostModules {
  suffix: string;
  /* Init once per resolved path. False only when the path does not exist. */
  load(path: string): boolean;
  installedDir?(feature: string): string | null;
}
interface EdHost {
  kind: 'browser' | 'node' | 'native';
  headless: boolean;
  localTimeZone?(): string | null;
  storage: EdHostStorage;
  /* browser: the page's own storage, kept when sync.ts moves storage into memory */
  pageStorage?: EdHostStorage;
  /* browser: the page's physical storage namespace, empty at the root */
  readonly browserStoragePrefix?: string;
  /* browser console: the connection owner (origin plus nonroot mount), fixed at page load */
  readonly browserConsoleOwner?: string;
  /* the shipped Scheme file NAME, the user's own, and a file by path (null: none) */
  config(name: string): string | null;
  /* A self-contained embed uses only the boot files bundled by its exporter. Full hosts omit this filter. */
  bootIncludes?(name: string): boolean;
  userConfig(name: string): string | null;
  readFile(p: string): string | null;
  loadLocalImage?(path: string): Promise<EdInlineImageLoadResult>;
  releaseLocalImage?(id: number): void;
  grantLocalImageAccess?(kind: 'file' | 'directory'): Promise<boolean>;
  loadPath: string[];
  modules?: EdHostModules;
  page: EdHostPage;
  /* the page was hidden or the program ends: flush what must persist */
  onSuspend(f: () => void): void;
  suspend?(): void;
  whenLoaded(f: () => void): void;
  /* browser: the texts the page fetched in served mode (Ed.bootServed) */
  sources?: Record<string, string>;
  clipboard?: string;
  setClipboard(s: string): void;
  /* native: the clipboard goes to the terminal or the window; true once sent. WHAT follows the number of lines where
     the program announces a copy (a frame attached over ssh) */
  onClipboard?: ((s: string, what?: string) => boolean) | null;
  /* open TARGET (a URL, or an absolute file name) in the desktop's application: null when it is on its way,
     else why not. CONFIRMED: the user said to open a file whose type is not on the allow-list */
  openUrl(target: string, confirmed: boolean): string | null;
  onCspViolation(f?: unknown): void;
  idle(f: () => void): unknown;
  nextFrame(f: () => void): unknown;
  asyncFiles?: EdHostAsyncFiles;
  /* native */
  files?: EdHostFiles;
  proc?: EdHostProc;
  syntax?: EdHostSyntax;
  /* a session that keeps nothing of the text and polls no file (edwin --private: ui-sensitive-session sets it) */
  readonly private?: boolean;
  /** Browser hosts only: allow a private session to confirm checked saves to /browser/. Recovery stays off. */
  allowPrivateBrowserWrites?: boolean;
  /* Literal argv, no shell. Output updates are incremental; the result contains the captured totals. */
  runProgram?(program: string, args: string[], input: string | null, timeoutMs: number,
    onOutput?: (stdout: string, stderr: string) => void,
    onCancel?: (cancel: () => void) => void, outputFile?: string): Promise<EdProgramResult>;
  readonly dirs?: { home: string; cwd: string; config: string; state: string };
  init?(): void;
  /* node: worker threads for the pool (host-node.cts) */
  workers?: boolean;
  workersUnavailable?: string | null;
  workerCount?: number;
  jobs?: EdHostJobs | null;
  makeWorker?(data: EdPoolWorkerData): EdPoolThread;
  /* Native V8: run the pool's trusted classic worker script in a separate isolate. */
  makeWorkerSource?(source: string): EdPoolThread | null;
}

/* ---------- OT: EdOT (ot.ts) ----------
   Two shapes of an edit: sequential ops ([pos, del text, ins], each against the text after the previous) and
   a TextOperation (retain n > 0, insert string, delete n < 0 over the whole document). */

type EdOTOp = [pos: number, del: string, ins: string];
interface EdTextOperation {
  /* components: retain (a positive number), insert (a string), delete (a negative number) */
  c: (number | string)[];
  baseLen: number;
  targetLen: number;
}
/* A sequenced batch in a history, for undo and rebase. */
interface EdOTBatch {
  ops: EdOTOp[];
  len?: number;
  ver?: number;
  cid?: unknown;
  undo?: { g: unknown; of?: unknown; ofCid?: unknown; re?: unknown } | null;
}
interface EdOTError extends Error {
  code: string;
}
interface EdOTApi {
  readonly editWireBytes: number;
  OTError: SchemeClass<EdOTError, [code: string, msg: string]>;
  apply(text: string, ops: EdOTOp[]): string;
  applyOp(text: string, op: EdOTOp): string;
  applySteps(text: string, ops: EdOTOp[], reverse: boolean, sliced: boolean): Generator<void, string>;
  checkOp(text: EdText, op: EdOTOp): void;
  check(text: string, ops: EdOTOp[]): number;
  invert(ops: EdOTOp[]): EdOTOp[];
  delta(ops: EdOTOp[]): number;
  fromOps(ops: EdOTOp[], len: number): EdTextOperation;
  toOps(o: EdTextOperation, text: EdText): EdOTOp[];
  applyOperation(s: string, o: EdTextOperation): string;
  compose(a: EdTextOperation, b: EdTextOperation): EdTextOperation;
  transform(a: EdTextOperation, b: EdTextOperation): [EdTextOperation, EdTextOperation];
  rebase(inc: EdOTOp[], baseLen: number, later: { ops: EdOTOp[]; len: number }[]): EdTextOperation;
  shiftMarker(p: number, type: 'before' | 'after', pos: number, delLen: number, insLen: number): number;
  pieceEnd(text: string, from: number, most: number): number;
  keepsPairs(text: EdText, pos: number, del: number, ins: string): boolean;
  hash(text: EdText): number;
  splitsPair(text: Pick<EdPhysicalText, 'length' | 'charCodeAt'>, pos: number): boolean;
  undoOps(group: { cid: unknown; g: unknown }, history: EdOTBatch[], text: EdText): { op: EdTextOperation; partial: boolean };
  undoSteps(group: { cid: unknown; g: unknown }, history: EdOTBatch[], text: EdText, first: number, sliced?: boolean,
    rebased?: (batches: EdOTBatch[]) => void): Generator<void, { op: EdTextOperation; partial: boolean }>;
  textBefore(text: EdText, batches: EdOTBatch[]): string;
  Op(): EdTextOperation;
  retain(o: EdTextOperation, n: number): EdTextOperation;
  insert(o: EdTextOperation, s: string): EdTextOperation;
  del(o: EdTextOperation, n: number): EdTextOperation;
}

/* ---------- pool: EdPool and the worker realm (pool.ts) ---------- */

/* What a job's function gets besides its item: the buffers it may read (mirrored in the worker), its
   arguments, the worker's state, progress reports, Scheme when the worker has it. */
interface EdPoolCtx {
  buffer(id: string | number): string;
  rope(id: string | number): Rope | null;
  version(id: string | number): number;
  args: any; // any: each job defines its own arguments
  state: Map<string, unknown>;
  worker: number;
  progress(v: unknown): void;
  scheme: { S: SchemeApi; L: LispApi } | null;
  transfer(...bufs: ArrayBufferLike[]): void;
  [field: string]: unknown;
}
/* A job: its source is shipped to the workers, so it may close over nothing but its DEPS. */
type EdPoolJobFn = (item: any, ctx: EdPoolCtx) => unknown; // any: each job defines its own items
interface EdPoolOpts {
  buffers?: EdBuffer[];
  buffersFor?: (item: any) => EdBuffer[]; // any: as the job's items
  affinity?: unknown;
  worker?: number;
  priority?: 'ui' | 'batch' | number;
  tag?: string;
  fallback?: 'local';
  chunk?: number;
  args?: unknown;
  timeout?: number;
  transfer?: ArrayBufferLike[];
  onProgress?: (v: unknown) => void;
  [opt: string]: unknown;
}
/* A job's promise: cancel stops it (hard: terminate its worker). */
interface EdPoolPromise<T = any> extends Promise<T> { // any: a job's result is the job's own
  req?: number;
  versions?: Map<number | string, number>;
  cancel?: (o?: { hard?: boolean }) => void;
}
interface EdPoolApi {
  readonly ok: boolean;
  readonly scheme: boolean;
  size: number;
  readonly alive: number;
  readonly ready: Promise<boolean>;
  setSize(n: number): void;
  stats(): Record<string, unknown>;
  JOB_LIMIT: number;
  define(name: string, fn: EdPoolJobFn, deps?: Function[]): void;
  run<T = any>(name: string, args?: unknown, opts?: EdPoolOpts): EdPoolPromise<T>; // any: as EdPoolPromise
  map<T = any>(name: string, items: unknown[], opts?: EdPoolOpts): EdPoolPromise<T[]>; // any: as EdPoolPromise
  local(name: string, args?: unknown, bufs?: EdBuffer[], mapArgs?: unknown): unknown;
  /* B's text from FROM to TO in N pieces at line boundaries */
  shards(b: EdBuffer, from: number, to: number, n: number): { id: string | number; from: number; to: number }[];
  cancel(p: EdPoolPromise<unknown>, o?: { hard?: boolean }): void;
  cancelAll(tag?: string): void;
  sync(b: EdBuffer): void;
  release(b: EdBuffer): void;
  evalForm(form: string, opts?: EdPoolOpts): EdPoolPromise<unknown>;
  callProc(name: string, args?: unknown[], opts?: EdPoolOpts): EdPoolPromise<unknown>;
  broadcast(src: string): Promise<unknown>;
  deliver(fn: () => void, now?: boolean): void;
  futureFromPromise(pending: Promise<SchemeValue>, cancel: () => void): SchemeValue;
  grep(source: string, flags: string, targets: (EdBuffer | string | { id: string | number; from: number; to: number })[], max?: number): EdPoolPromise<{ target: unknown; hits: Int32Array; truncated: boolean }[]>;
  /* the word index of buffers, for completion */
  wordIndex(t: string, src: string, cap: number): EdWordIndex;
  wordsIn(b: EdBuffer, src: string, sync?: boolean): EdWordIndex;
  wordsWithPrefix(ix: EdWordIndex, lower: string, fn: (w: string) => void): void;
  rankAsync(list: FuzzyList, opts: FuzzyQuery): Promise<FuzzyRanks> | null;
  unlist(list: FuzzyList): void;
  /* lex B in a worker: false when it cannot */
  lexAsync(b: EdBuffer): boolean;
  _fail?: unknown;
  _slots?: unknown;
  _codec?: unknown;
  Future?: unknown;
  [field: string]: unknown;
}
/* host.makeWorker's argument: what a Node worker thread starts with. */
interface EdWordIndex { n: number; words: string; lower: string; off: Int32Array; loff: Int32Array }
interface EdPoolWorkerData {
  k: number;
  withScheme: boolean;
  lexSource: string;
  limits: { SCHEME_TIMEOUT: number; MIRROR_BUDGET: number };
}
/* A worker as the pool drives it: a Web Worker or a native/Node transport. */
interface EdPoolThread {
  onmessage: ((ev: { data: any }) => void) | null; // any: messages are checked by their t field
  onerror: ((ev: { message: string; preventDefault(): void }) => void) | null;
  postMessage(m: unknown, transfer?: unknown[]): void;
  terminate(): void;
  closed?: boolean;
  ref?(): void;
  unref?(): void;
}
/* The structured clone codec for Scheme values crossing to a worker. */
interface EdCodecApi {
  encode(x: unknown): unknown;
  decode(x: unknown): unknown;
  hooks: { buffer?: (h: { id: string | number; name?: string; ver?: number }) => unknown };
}
/* The worker realm's prims: install the worker's state, set its id. */
interface EdPrimsApi {
  install(w: unknown): void;
  setId(k: number): void;
}

/* ---------- display: model frames (display.ts) ---------- */

type EdClipboardSelection = 'clipboard' | 'primary';
interface EdQueuedClipboardCommand {
  name: 'primary-yank' | 'system-clipboard-yank';
  valid(): boolean;
  run(): Promise<void>;
}
interface EdDisplayClipboard {
  /* Without a separate primary selection, Evil's * aliases + and mouse does not use primary. */
  primary?: boolean;
  read(selection: EdClipboardSelection): Promise<string | null>;
  write(selection: EdClipboardSelection, text: string): void;
}

type EdInlineImageLoadResult =
  | { id: number; width: number; height: number; src?: string }
  | { error: string };
type EdInlineImageView = (Extract<EdInlineImageLoadResult, { id: number }> & { replace: boolean; note?: never })
  | { replace: boolean; note: string; id?: never; width?: never; height?: never; src?: never };
interface EdInlineImagePlacement { id: number; x: number; y: number; w: number; h: number }

/* A model frame's backend: a terminal (native main.ts), a window (native gui.ts), a test. */
interface EdDisplayBackend {
  size(): { cols: number; rows: number } | null;
  draw(model: EdDisplayModel): void;
  /* Draw the next model whole: something else may have written to the screen. */
  repaint?(): void;
  bell?(): void;
  theme?: 'light' | 'dark' | null;
  tty?: boolean;
  gui?: boolean;
  /* The window can not be seen. */
  hidden?: boolean;
  fontScale?: { readonly current: number; readonly baseline: number; set(px: number, frame: EdFrame): void };
  clipboard?: EdDisplayClipboard;
  loadImage?(path: string): Promise<EdInlineImageLoadResult>;
  releaseImage?(id: number): void;
}
/* A face: colours '#rrggbb'. */
interface EdFace {
  fg: string;
  bg: string;
  weight?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  underlineColor?: string;
  strike?: boolean;
  box?: boolean;
  /* fg for a terminal with sixteen colours, where a mix of two is lost. */
  plain?: string;
  /* GUI-only alternate backgrounds for selection and modeline transitions. */
  selectionBase?: string;
  focusOther?: string;
}
/* A segment of a row: TEXT takes W cells from column X in face F. cw: each character's width (gui.ts). */
interface EdSegment {
  x: number;
  w: number;
  text: string;
  f: number;
  cw?: number[];
}
type EdCursorShape = 'box' | 'bar' | 'hbar' | 'half' | 'hollow';
/* What display.ts hands the backend each redisplay: plain data, so it can go as JSON. */
interface EdDisplayScroll {
  bufferId: string;
  version: number;
  folds: number;
  textX: number;
  textW: number;
  horizontal: number;
  /* Visible text rows as (buffer line start, wrapped row index), in order. */
  keys: [number, number][];
}
interface EdDisplayModel {
  cols: number;
  rows: number;
  theme: 'light' | 'dark';
  focused: boolean;
  title: string;
  /* faces[0] is the default face */
  faces: EdFace[];
  /* one list of segments per row */
  lines: EdSegment[][];
  ligatures?: boolean;
  images?: EdInlineImagePlacement[];
  cursor: { x: number; y: number; shape: EdCursorShape; color?: string; fg?: string } | null;
  /* the cursors of the windows without the keyboard */
  ghosts: { x: number; y: number }[];
  /* other writers' cursors */
  presence: { x: number; y: number; label: string; color: string }[];
  windows: { id: number; x: number; y: number; w: number; h: number; selected: boolean; buffer: string; start: number; lastLine: number; scroll?: EdDisplayScroll }[];
  scrollBlocked?: boolean;
}
/* An input event in cell terms, for Ed.display.input. */
type EdDisplayEvent =
  | { type: 'key'; key: string }
  | { type: 'paste'; text: string; invalidUtf8?: true }
  | { type: 'focus'; focused: boolean }
  | { type: 'mouse'; action: 'down' | 'drag' | 'up' | 'wheel'; x: number; y: number; button?: number; dy?: number; shift?: boolean; meta?: boolean; ctrl?: boolean }
  | { type: 'resize' };
/* What is at a cell of a model frame. */
type EdDisplayHit =
  | { area: 'text'; window: EdWindow; pos: number }
  | { area: 'modeline'; window: EdWindow }
  | { area: 'tab'; tab: EdTab; window?: undefined }
  | { area: 'divider' | 'echo' | 'tab-bar'; window?: undefined }
  | null;
/* A glyph of a rendered line: T shown in W cells, at offset P, with classes K; CUR: the cursor's cell. */
interface EdGlyph {
  t: string;
  w: number;
  p: number;
  k: string;
  cur: boolean;
}
interface EdTextRowLayout {
  count: number;
  rowAt(p: number): number;
  startOf(row: number): number;
  endOf(row: number): number;
  column(row: number, position: number): number;
  atColumn(row: number, column: number): number;
  close(): void;
}
interface EdDisplayApi {
  /* the palette tokens of the light and dark themes, and each class's face spec in tokens */
  PALETTE: Record<'light' | 'dark', Record<string, string>>;
  FACES: Record<string, Record<string, unknown>>;
  resolveFace(key: string, theme: 'light' | 'dark'): EdFace;
  parseColor(s: string): [number, number, number, number] | null;
  charWidth(cp: number): number;
  strWidth(s: string): number;
  cut(s: string, most: number): string;
  clip(s: string, cols: number): string;
  glyphsOf(line: EdRenderedLine): EdGlyph[];
  wrap(g: EdGlyph[], cols: number, nowrap?: boolean): EdGlyph[][];
  wrapBreak(first: number, overflow: number, lastSpace: number): number;
  textColumns(w: EdWindow): number;
  textRoom(w: EdWindow): { cols: number; rows: number };
  pageTextLayout(w: EdWindow, b: EdBuffer, start: number, end: number): EdTextRowLayout | undefined;
  windowRects(): EdWindowRect[];
  fits(tree: EdPaneTree, cols: number, rows: number): boolean;
  resizeWindow(w: EdWindow, cols: number, rows: number, repeat?: boolean): void;
  balanceWindows(): void;
  frameModel(f: EdFrame): EdDisplayModel;
  posAt(f: EdFrame, x: number, y: number): EdDisplayHit;
  redraw(f: EdFrame): void;
  setTheme(f: EdFrame, theme: string | null): void;
  /* the theme frame F shows: data-theme (load-theme), else the frame's own, else the host's preference */
  themeOf(f: EdFrame | null): 'light' | 'dark';
  input(f: EdFrame, ev: EdDisplayEvent): void;
  readClipboard(selection: EdClipboardSelection): Promise<string | null>;
  readClipboard<T>(selection: EdClipboardSelection, apply: (text: string | null) => T): Promise<T>;
  cancelClipboard(f: EdFrame): void;
}

/* ---------- modules: the other files' exports ---------- */

/* An Evil range: [beg, end, type]. */
type EdRange = [beg: number, end: number, type: 'char' | 'inclusive' | 'exclusive' | 'line' | 'block' | string];

/* a character typed in Replace state at AT, over OLD (null: over nothing) */
interface EdReplaced { at: number; old: string | null }
interface EdInsertFinish { callback: SchemeProcedure; anchors: EdMarker[]; origin: number }

/* evil-core.ts; evil-ex.ts adds exExecute. */
interface EvilCoreApi {
  stateOf(b?: EdBuffer | null): EdEvilState | null;
  setState(b: EdBuffer, s: EdEvilState): void;
  visualBounds(b: EdBuffer): EdRange;
  visualRange(b: EdBuffer, exit?: boolean): EdRange;
  readRange(): Promise<EdRange>;
  keysToText(keys: string[]): string;
  textToKeys(text: string): string[];
  typeNormally(keys: string[]): Promise<void>;
  clampNormal(b: EdBuffer): void;
  graphemeEdge(b: EdBuffer, p: number, after: boolean, maxRow?: number): number;
  replacedBefore(b: EdBuffer): EdReplaced | undefined;
  firstNonBlank(t: EdText, p: number): number;
  prepareJump(window: EdWindow, buffer: EdBuffer, position: number, fence?: EdBuffer): () => boolean;
  exitVisual(b: EdBuffer): void;
  enterInsert(b: EdBuffer, count?: number, open?: boolean): void;
  defvar: LispApi['defvar'];
  D: LispApi['D'];
  CMD: LispApi['CMD'];
  put: LispApi['put'];
  /* a symbol property (evil-core's own, not L.get) */
  get: LispApi['prop'];
  aux(mode: string, st: string, create?: boolean): EdKeymap | null;
  KM(name: string): EdKeymap | null;
  /* set by evil-ex.ts */
  exExecute?: (line: string) => Promise<unknown>;
}
interface EvilExApi {
  vimRegex(pat: string): RegExp;
  exExecute(line: string): Promise<unknown>;
  resolveEx(name: string): unknown;
}
/* complete.ts: the in-buffer completion popup (corfu). */
interface CompleteApi {
  open(b: EdBuffer, auto?: boolean, min?: number): boolean;
  /* the popup over CANDS, completing the text from START (PREFIX) to point */
  show(start: number, prefix: string, cands: EdCompletion[], auto: boolean, b?: EdBuffer): void;
  close(): void;
  accept(): Promise<void> | void;
  /* how many characters at the start of the candidate TEXT are the ones typed: a correction has none */
  typed(c: { prefix: string }, text: string): number;
  /* TAB and C-SPC: the popup opened (one candidate inserted at once); a promise while a language server is asked */
  atPoint(b: EdBuffer): boolean | Promise<boolean>;
  prefixAt(b: EdBuffer): { start: number; text: string; [k: string]: unknown } | null;
  fileCandidates(text: string): EdCompletion[];
  /* lsp.ts's: a language server's candidates before the words and file names */
  setSource(s: CompleteSource | null): void;
}
/* Candidates that come later (lsp.ts): typed, after a key typed with corfu-auto on, whether it takes the popup
   over for B, never waiting; ask, for TAB and C-SPC, null when it does not complete in B, else a promise of
   whether it opened the popup. */
interface CompleteSource {
  typed(b: EdBuffer, min: number): boolean;
  ask(b: EdBuffer): Promise<boolean> | null;
}
/* A completion candidate: its text, its score and an annotation shown beside it; APPLY, when given, inserts it
   instead of the text (a language server's item and its other edits). */
interface EdCompletion { text: string; score: number; ann: string; apply?: (b: EdBuffer) => Promise<void> | void }

/* Display-only suggestion from the editor owner's command controller. */
declare var EdInline: {
  ghost(w: EdWindow): string;
  localMessage(message: unknown, frame: EdFrame): void;
} | undefined;
/* stack.ts: snippets. */
interface YasApi {
  keyAt(b: EdBuffer): SchemeValue[] | false;
}
/* stack.ts, markdown.ts and ai.ts export more for the tests; the core reads none of it. */
interface EdModuleExports {
  [name: string]: unknown;
}
/* brain.ts, as Markdown follows links with it: open a node of brain by its reference, and the reference of the
   note with a title or alias (null with none, and where there is no edwind to ask). */
interface BrainApi {
  open(ref: string, active?: () => boolean): Promise<EdBuffer | false>;
  noteTitled(title: string): Promise<string | null>;
  saveNote(b: EdBuffer, again?: boolean): Promise<false>;
  createAgainQuestion(b: EdBuffer): Promise<string> | null;
  status: BrainStatusApi;
}
/* vc.ts: the commit message buffer. Vc.message opens one; the promise gives the cleaned message, or null when
   it is aborted or its buffer killed. */
interface VcMessageOptions {
  name: string;
  text?: string;
  /* the prefix of a comment line: '#' (git's default), 'JJ:' for jj */
  comment?: string;
  /* the message given back as the buffer holds it, uncleaned, to a program that cleans it with its own comment
     character (a git rebase); whether it is empty is still judged without COMMENT lines */
  raw?: boolean;
  /* Run inside the finish command with the message it would give, before handing it off; a rejection leaves the
     buffer open. */
  beforeFinish?: (check: () => void, msg: string) => Promise<void>;
  /* only a fresh finish key pressed in the buffer, on the text it holds, gives the message: any other finish is
     refused, not asked (its question could not show the whole message) */
  fresh?: boolean;
}
interface VcPending {
  comment: string;
  raw: boolean;
  fresh?: boolean;
  beforeFinish?: VcMessageOptions['beforeFinish'];
  done(msg: string | null): void;
}
/* vc.ts: running git and jj. A repository is its program and its root; Vc.start and Vc.run give the child's
   options but its directory (the root) and environment, which are Vc's. */
type VcTool = 'git' | 'jj';
interface VcRepo {
  vcs: VcTool;
  root: string;
}
/* Private to the Vc runner. Only repo objects issued by worktree-repo.ts carry this association. */
interface VcWorktreeScope {
  readonly cwd: EdCheckedCwd;
  readonly gitDir?: string;
  readonly commonDir?: string;
  readonly closed: boolean;
  readonly children: Set<EdProc>;
  check(): void;
}
/* progress: the child's error output goes to *vc-process* as it comes, a run of progress updates (each ended by a
   carriage return) shown as its latest, rather than its head once it has ended (fetch, pull and push);
   keepMessage: for merge, cherry-pick, revert and rebase alone, git's editor is `:`, so a commit git makes going
   on after a conflict takes the message git prepared as it is; edit: for git rebase alone, the frame is git's
   sequence editor and editor: each file git gives it to edit (its absolute path) goes to edit, whose true hands
   it back as it is then, false aborts it, and null leaves it unanswered (not a file it asked for); the timeout
   counts only while no file is being edited, and the child's input stays open */
type VcRunOptions = Omit<EdProcOptions, 'cwd' | 'cwdHandle' | 'env' | 'clearEnv'> & {
  progress?: boolean; keepMessage?: boolean; literalPaths?: boolean; edit?: (file: string) => Promise<boolean | null>;
  beforeWrite?: () => Promise<void>;
  /* Only apply --cached: its transaction owns a private index in the validated Git directory. */
  checkedIndex?: { dir: string; prepare(checkTrust: () => void): Promise<string> };
  proofIndex?: string; // read-only semantic proof of a sealed, private index
  /* Given the argv as the child is spawned with it (the program by its name). */
  spawned?(argv: readonly string[]): void;
  /* false: a git write that runs no hook, trusted or not (its drivers still need trust) */
  hooks?: false;
};
interface VcApi {
  message(opts: VcMessageOptions): Promise<string | null>;
  abortMessage(buffer: EdBuffer): void;
  cleanMessage(text: string, comment: string): string;
  origin(repo?: VcRepo): () => void;
  repoBinding(repo: VcRepo): () => void;
  pathLabel(path: string): string;
  /* what runs in the background, by repository root: Git's remote and sequencer commands, jj's remote
     commands and Scheme's writes (src/vc-write.ts) take the one slot */
  busy: Map<string, string>;
  /* whether E is a write's refusal for want of project trust (to run hooks or drivers), asked or revoked */
  untrusted(e: unknown): boolean;
  /* whether git SUB, a write run now in R with its hooks, would find one to run (R trusted, a hook there) */
  hooked(r: VcRepo, sub: string): Promise<boolean>;
  /* the settings of every scope that bear on git's transport (TRANSPORT_SETTINGS), R's own (local, worktree and the
     files they include) marked LOCAL; refused, naming it, a setting R's own configuration may not make (R not
     trusted) */
  transportConfig(r: VcRepo): Promise<{ key: string; value: string; local: boolean }[]>;
  /* R's common git directory, the one its linked work trees share */
  commonDir(r: VcRepo): Promise<string>;
  /* git SUB run in R as a write: true when its drivers or hooks may run (trust asked, as the command loop asks it,
     when it needs it); refused (untrusted) when declined */
  writeTrust(r: VcRepo, sub: string): Promise<boolean>;
  /* how long, in ms, a remote command may print nothing before Edwin says it waits on the remote */
  remoteQuiet: number;
  /* the repository an absolute directory is in (jj first; with 'git', git's alone), from the file system;
     null outside one */
  repo(dir: string, only?: 'git'): VcRepo | null;
  worktreeScopeOf?(r: VcRepo): VcWorktreeScope | undefined;
  start(r: VcRepo, args: string[], opts?: VcRunOptions): Promise<EdProc>;
  run(r: VcRepo, args: string[], opts?: VcRunOptions & { input?: string }): Promise<EdProcResult>;
  runIndexProof(r: VcRepo, proofIndex: string, maxBytes: number, select: (manifest: EdProcResult) => Promise<string[]>): Promise<EdProcResult | null>;
  /* the changed buffers visiting files in the repository (none in .git or .jj), as they are now */
  saveTargets(r: VcRepo): VcSaveTarget[];
  /* ask once, fresh, whether to save TARGETS (by default saveTargets), named in the question, before DOING, and
     save exactly them on y (true once saved); CANCEL ends the question */
  offerSave(r: VcRepo, doing: string, targets?: VcSaveTarget[], cancel?: EdPromptCancel): Promise<boolean>;
}
/* vc.ts: a changed buffer to offer to save, as it was when listed */
interface VcSaveTarget { b: EdBuffer; file: string | null; ver: number; dirty: number }

/* vc-diff.ts: a unified diff as files and hunks, and the partial patches staging applies. A hunk's lines keep
   their first character (' ', '-', '+', '\'); a path is unprefixed and unquoted, null for /dev/null; a mode is
   git's octal text. text is the file's part of the diff as it was given. */
interface VcDiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}
type VcDiffStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'unmerged';
interface VcDiffFile {
  oldPath: string | null;
  newPath: string | null;
  status: VcDiffStatus;
  oldMode: string | null;
  newMode: string | null;
  binary: boolean;
  /* a name is not UTF-8 (shown one character per byte): only the whole file can be picked */
  notUtf8: boolean;
  header: string[];
  hunks: VcDiffHunk[];
  text: string;
}
/* a whole file ({file}), a hunk ({file, hunk}) or lines of one by their index in its lines ({file, hunk, lines}) */
interface VcDiffPick {
  file: number;
  hunk?: number;
  lines?: number[];
}
interface VcDiffApi {
  /* the switches a git diff for parse is taken with, after the subcommand */
  gitArgs: readonly string[];
  parse(text: string): VcDiffFile[];
  /* the patch for the picks, to apply forwards or with --reverse; null when nothing is picked */
  patch(files: VcDiffFile[], picks: VcDiffPick[], reverse?: boolean): string | null;
}

/* ---------- modules: JSON-RPC for language servers (lsp-rpc.ts) ---------- */

/* Content-Length framed bodies, in order, to the decoder's function; push throws lsp-error at the first fault in
   the framing and refuses after it. */
interface LspRpcDecoder {
  push(chunk: string): void;
}
interface LspRpcOptions {
  frameTimeout?: number;
  /* framed text for the server's input; false or a throw closes the connection */
  write(text: string): boolean | void;
  /* what to answer the server's requests with, by method (a value or a promise of one); the rest are answered
     method not found */
  requests?: Record<string, (params: unknown) => unknown>;
  onNotification?(method: string, params: unknown): void;
  /* once, when the connection closes (a broken stream, closed input, or close), with why */
  onClose?(why: string): void;
}
/* A request's result (null when the server gave none); cancel rejects it and tells the server. */
interface LspRpcRequest extends Promise<unknown> {
  readonly id: number;
  cancel(): void;
}
interface LspRpcConnection {
  /* the server's output, as it comes */
  receive(chunk: string): void;
  /* TIMEOUT in ms (absent: LspRpc.DEFAULT_TIMEOUT; 0 or Infinity: none) */
  request(method: string, params?: unknown, opts?: { timeout?: number }): LspRpcRequest;
  notify(method: string, params?: unknown): void;
  /* rejects every request still waiting with WHY */
  close(why?: string): void;
  /* why it closed, or null while open */
  closed(): string | null;
  /* how many requests wait for an answer */
  pending(): number;
}
interface LspRpcApi {
  encode(msg: unknown): string;
  decoder(on: (body: string) => void): LspRpcDecoder;
  connect(opts: LspRpcOptions): LspRpcConnection;
  readonly HEADER_MAX: number;
  readonly BODY_MAX: number;
  readonly DEFAULT_TIMEOUT: number;
}

/* ---------- modules: EditorConfig (editorconfig.ts) ---------- */

/* One .editorconfig: whether it says root = true, and its sections' names and pairs in order. */
interface EditorConfigFile {
  root: boolean;
  sections: [glob: string, pairs: [name: string, value: string][]][];
}
interface EditorConfigApi {
  parse(text: string): EditorConfigFile;
  /* whether a section's GLOB matches REL, a path from its file's directory */
  matches(glob: string, rel: string): boolean;
  /* FILE's properties (FILE absolute), READ giving each directory's NAME file (.editorconfig) or null */
  properties(file: string, read: (path: string) => string | null, name?: string): Map<string, string>;
  /* the longest .editorconfig read; what the sections of one search may come to, each its name's length and
     SECTION_COST */
  readonly MAX_FILE: number;
  readonly MAX_GLOBS: number;
  readonly SECTION_COST: number;
}

/* ---------- editor: language server sessions (lsp.ts) ---------- */

/* A declared server: its name, the major modes it serves, its argv, its settings (JSON, null for none, or a
   function of the project's root giving them). */
interface LspServer { name: string; modes: string[]; argv: string[]; settings: unknown }
/* One server process for a root: starting (initialize sent), running, restarting (waiting to start again after
   it ended), stopping, stopped, failed (ended too often in a row). */
interface LspSession {
  readonly name: string;
  readonly root: string;
  readonly state: 'starting' | 'running' | 'restarting' | 'stopping' | 'stopped' | 'failed';
  readonly proc: EdProc | null;
  readonly conn: LspRpcConnection | null;
  /* the server's capabilities from its initialize answer, while it runs */
  readonly capabilities: Record<string, unknown> | null;
  readonly buffers: Set<EdBuffer>;
  /* starts again since the last start by the user, or since it last ran for timing.healthy */
  readonly restarts: number;
  /* how it last ended */
  readonly why: string | null;
  /* the server's settings for this root (null: none) */
  readonly settings: unknown;
}
interface EdLanguageChunk { rows: SchemeValue[]; more: boolean; extra?: SchemeValue[] }
interface EdLanguagePages { pull(budget: number): EdLanguageChunk | false }
type EdLanguageWait = <T>(work: Promise<T>, cancel?: () => void) => Promise<T>;
interface EdLanguageDocument {
  current(): boolean;
  atPoint(): boolean;
  supports(kind: string, required?: boolean): boolean;
  request(kind: string, args: SchemeValue[], wait: EdLanguageWait, taskLive?: () => boolean): Promise<EdLanguagePages | undefined>;
  bind(page: SchemeValue[], document: SchemeValue): void;
  retainPages(pages: EdLanguagePages): () => EdLanguagePages | undefined;
}
interface EdLspApi {
  documentAt(b: EdBuffer, offset: number): EdLanguageDocument;
  documentIfReady(b: EdBuffer): EdLanguageDocument | false;
  prepareDocument(turn: () => Promise<void>, accept: (valid: () => boolean) => boolean): Promise<boolean>;
  applyDocumentEdits(documents: EdLanguageDocument[], plans: SchemeValue[]): SchemeValue;
  /* the bounds in ms (and restartMax, a count); the suites shorten them */
  timing: { connect: number; shutdown: number; exitWait: number; killWait: number; restartDelay: number; restartMax: number; healthy: number; idle: number; change: number; request: number; eldoc: number; diagnostics: number; completion: number; symbols: number };
  /* a file: URI for an absolute path */
  uri(path: string): string;
  /* declare a server; while the image replays it is skipped with a message and null is returned */
  define(name: string, modes: string[], argv: string[], settings?: unknown): LspServer | null;
  servers(): LspServer[];
  serverFor(b: EdBuffer): LspServer | null;
  /* where B's server runs: its project, else its file's directory; null when its file is not on this machine */
  rootOf(b: EdBuffer): string | null;
  /* B's server's session in its root, started when there is none (or it had failed), B attached to it (eglot-mode on,
     its document opened once the server runs) */
  start(b: EdBuffer): LspSession;
  /* settles once the session's server is initialized; rejects when it is shut down or fails */
  ready(s: LspSession): Promise<void>;
  shutdown(s: LspSession): Promise<void>;
  shutdownAll(): Promise<void>;
  /* null when every server was shut down while S shut down: nothing is started */
  reconnect(s: LspSession): Promise<LspSession | null>;
  sessions(): LspSession[];
  sessionOf(b: EdBuffer): LspSession | null;
  /* the last of the server's error output */
  stderr(s: LspSession): string;
  /* send B's edits since its server last heard of them (didChange), at once: before a request about B */
  flush(b: EdBuffer): void;
  /* the LSP languageId of a major mode */
  languageId(mode: string): string;
  /* B's diagnostics where they are now in its text, by place: severity 1 (error) to 4, message, source and code */
  diagnostics(b: EdBuffer): { start: number; end: number; severity: number; message: string; source: string }[];
  /* whether PATTERN, a watcher's glob, matches the path P as given; null for a pattern refused (the suites) */
  globMatches(pattern: string, p: string): boolean | null;
}

/* vc-git.ts: the drawing git's buffers share, for the views of other version control (vc-jj.ts). A span is
   [from, to, face] from its line's start, the face one of VcView.faces. A line's extra says what RET does there:
   visit a file of the work tree at a line, show a revision (by the kind's show), or read more (by its more). */
type VcSpans = [number, number, number][];
interface VcRowExtra {
  visit?: { path: string; line: number };
  revisionFile?: VcDiffFile;
  show?: string;
  more?: boolean;
}
interface VcDrawer {
  line(key: string, text: string, spans?: VcSpans, extra?: VcRowExtra): void;
  /* a section under the current one: its heading, then BODY unless it is folded */
  section(key: string, heading: string, spans: VcSpans, hasBody: boolean, body: () => void, extra?: VcRowExtra): void;
}
/* A kind of view: its buffers' name (`*NAME: REPO*`) and major mode, how its model is drawn and read again (g r),
   and what RET does on a line that shows a revision or (in a kind that draws such a line) reads more. */
interface VcViewKind {
  name: string;
  mode: string;
  draw(model: unknown, r: VcRepo, d: VcDrawer): void;
  read(r: VcRepo, model: unknown): Promise<unknown>;
  show(r: VcRepo, rev: string): Promise<false>;
  more?(b: EdBuffer): Promise<false>;
  checkVisit?(): Promise<void>;
}
interface VcViewApi {
  faces: { SECTION: number; DIM: number; BRANCH: number; REMOTE: number; HASH: number; HUNK: number; ADDED: number; REMOVED: number };
  /* show MODEL in KIND's buffer for R (made when none is open) in the selected window; FRESH forgets its folds */
  open(r: VcRepo, kind: VcViewKind, model: unknown, fresh: boolean): EdBuffer;
  /* B's model, B a buffer of KIND; else a user-error */
  model(b: EdBuffer, kind: VcViewKind): unknown;
  /* what the line at point in B, a buffer of KIND, says RET does there; null on a line that says nothing */
  at(b: EdBuffer, kind: VcViewKind): VcRowExtra | null;
  fileSelection(b: EdBuffer, kind: VcViewKind): { repo: VcRepo; path: string; file?: VcDiffFile; selection: SideDiffSelection };
  /* the same for every selected line in Visual state (which it leaves), else for the line at point */
  selected(b: EdBuffer, kind: VcViewKind): VcRowExtra[];
  /* draw B again, optionally installing a newly read external model */
  redraw(b: EdBuffer, model?: unknown): void;
  /* read B again (its kind's read) and draw it, keeping folds and point */
  refresh(b: EdBuffer): Promise<void>;
  /* a file's hunks under D's current section, each a section of its lines that RET visits */
  hunks(d: VcDrawer, path: string, hs: VcDiffHunk[]): void;
  /* a file's heading: its label padded, then its name (`old -> new` for a rename or copy) */
  fileHeading(label: string, path: string, orig: string | null): { text: string; spans: VcSpans };
  /* a name as a line shows it: control characters as ? */
  shown(s: string): string;
}

/* ---------- native: desktop Edwin (native/js) ---------- */

/* __n: the natives the Rust shell gives (native/src/natives.rs). File calls throw with the system's
   message; reading a missing file gives null. */
/* Values and operations crossing the native module bridge; V8 owns the opaque externals. */
type EdModuleBridge = (...args:
  | ['error' | 'intern', string]
  | ['symbolName' | 'isNil' | 'car' | 'cdr' | 'getUser', SchemeValue]
  | ['nil']
  | ['cons', SchemeValue, SchemeValue]
  | ['call', SchemeValue, SchemeValue[]]
  | ['define', string, number, number, string, (args: SchemeValue[]) => SchemeValue]
  | ['makeUser', unknown]
) => unknown;
interface EdNatives extends EdNativeFileDecoder {
  moduleSuffix(): string | null;
  modulePath(path: string): string | null;
  moduleLoad(canonical: string, bridge: EdModuleBridge): void;
  moduleInstalledDir(feature: string): string | null;
  moduleManageStart(request: string): number;
  moduleManagePoll(id: number): string | null;
  moduleManageCancel(id: number): boolean;
  /* run an embedded source (native/js/NAME or a core file) */
  load(name: string): void;
  shippedConfig(name: string): string | null;
  shippedSource(name: string): string | null;
  installedDataDir(): string | null;
  readonly version: string;
  args(): string[];
  print(s: string): void;
  eprint(s: string): void;
  env(name: string): string | undefined;
  cwd(): string;
  localTimeZone(): string | null;
  now(): number;
  readFile(path: string): string | null;
  readFileBytes(path: string): Uint8Array | null;
  readFileBytes(path: string, revision: true): [Uint8Array, string] | null;
  pathFromBytes?(bytes: Uint8Array): string | null;
  /* With SINGLELINK, also refuse any hard link on the opened file. */
  readRegularFileBytes(path: string, maxBytes: number, singleLink?: boolean, stamp?: string): Uint8Array | null;
  readRegularFileAsync(path: string, maxBytes: number, receive: (bytes: Uint8Array | null, error: string | null) => void, excluded?: string): number;
  /* With FROM, at most MAX_BYTES from that byte on of a file that may be growing, with the size and the identity of the
     file that supplied them. */
  readRegularFileAsync(path: string, maxBytes: number, receive: (bytes: Uint8Array | null, error: string | null, size: number, identity: string) => void, excluded: string | undefined, from: number): number;
  previewFile(path: string, receive: (bytes: Uint8Array | null) => void): number;
  diagnosticIdentity(path: string, receive: (id: EdDiagnosticIdentity | null) => void, excluded?: string): number;
  visitFile(path: string, receive: (...args:
    [bytes: null, revision: null, error: string] |
    [bytes: null, revision: null, error: null, diskRevision: EdDiskMissingRevision] |
    [bytes: Uint8Array, revision: string, error: null, diskRevision: EdDiskFileRevision]
  ) => void, revision?: string, root?: string, rootIdentity?: string, parent?: string, entry?: string, limit?: number, excluded?: string): number;
  inventoryFiles(path: string, home: string, discover: boolean, receive: (names: string[] | null, count: number | null, status?: EdProjectInventory | null, error?: string | null, revisions?: string[]) => void, checked?: boolean, excluded?: string): number;
  cancelFileIo(id: number): void;
  encodeUtf8(text: string): Uint8Array;
  /* Both write on a thread of their own, in order, and only over the file that STAMP names (null: none). */
  /* REPLY's TEXT is undefined when TEXT was written, else what another editor wrote first (null: no file), with its stamp. */
  writeSettingsFile(path: string, stamp: string | null, text: string, reply: (error: string | null, stamp: string | null, text?: string | null) => void): number;
  /* Return when the write ID is over and its reply has run. */
  waitStateWrite(id: number): void;
  stateWriting(): boolean;
  tryStateLock(path: string, create: boolean): number | null;
  releaseStateLock(token: number): void;
  writeFile(path: string, text: string | Uint8Array, exclusive?: boolean): void;
  diskState(path: string, forExport?: boolean, reviewedParent?: string, reviewedIdentity?: string): EdDiskRevision;
  entryIdentity(path: string): string | null;
  readCheckedDisk(path: string, maxBytes?: number, followLinks?: boolean, forExport?: boolean):
    [EdDiskMissingRevision] | [EdDiskFileRevision, Uint8Array, string];
  writeCheckedDisk(path: string, bytes: Uint8Array, parent: string, forExport: boolean,
    ...proof: [] | [location: string, identity: string, content: string, permissions: string, links: number, allowReadOnly: boolean]): EdDiskFileRevision;
  writePrivateState(path: string, text: string): void;
  appendPrivateState(path: string, text: string): void;
  /* With SINGLELINK, append only to an unaliased regular file without following a final link. */
  appendFile(path: string, text: string, singleLink?: boolean): void;
  /* mtime in milliseconds */
  stat(path: string): { dir: boolean; size: number; mtime: number; mode: number } | null;
  /* Opaque version of the file at PATH, used by auto-revert. */
  fileStamp(path: string, directory?: boolean): string | null;
  aiFileIdentity(path: string, directory: boolean): string | null;
  aiSha256(text: string): string;
  sameFile(a: string, b: string): boolean;
  realpath(path: string): string | null;
  readDir(path: string, limit?: number): [name: string, dir: boolean][];
  remove(path: string): void;
  /* private (0700) unless MODE is given, which the umask narrows */
  mkdirs(path: string, mode?: number): void;
  /* Dired: a name with a final link not followed (null: nothing there), and descriptor-relative deletion. */
  lstat(path: string): EdFileEntry | null;
  /* True only on a definite not-found/not-a-directory error, without following a final link. */
  pathAbsent(path: string): boolean;
  rename(src: string, dst: string, parent?: string, entry?: string): void;
  copyTree(src: string, dst: string, parent?: string, entry?: string): void;
  treeScan<T extends boolean>(dir: string, namesOnly: T, receive: EdTreeReply<T extends true ? string : EdFileTreeIndexEntry, EdTreeScanStatus>,
    spelling?: string, parent?: string, entry?: string, referent?: string): number;
  treeRows(dir: string, identity: string, names: string[], receive: EdTreeReply<EdRemoteEntry, null>,
    spelling?: string, parent?: string, entry?: string, referent?: string): number;
  treeProbe(dir: string, name: string, receive: EdTreeReply<never, EdTreeProbe>): number;
  treeMtime(dir: string, receive: EdTreeReply<never, number | null>): number;
  treePreflight(op: EdDiredOperation, src: string, dst: string | null, parent: string, entry: string): void;
  treeRemove(dir: string, identity: string, name: string, recursive: boolean, entry?: string): EdFileDeletion;
  readStdin(): { text: string; invalidUtf8: boolean };
  programStart(program: string, args: string[], input: string | number | null, timeoutMs: number, sshGeneration?: number, outputFile?: string, agent?: boolean): number;
  programPoll(id: number, rawStdout?: boolean): (Omit<EdProgramResult, 'status'> & { status?: EdProgramResult['status']; stdoutBytes: number }) | null;
  programCancel(id: number): void;
  sshCommitAuthorize(id: number): void;
  sshInputCreate(): number;
  sshInputAppend(id: number, chunk: string | Uint8Array): void;
  sshInputDrop(id: number): void;
  ttyOpen(): boolean;
  ttyClose(): void;
  ttyWrite(s: string): void;
  ttyFlush(): void;
  ttySize(): [cols: number, rows: number];
  /* stop until SIGCONT */
  suspend(): void;
  exit(code: number, restart?: boolean): void;
  sockOpen(path: string): number;
  sockSend(id: number, s: string): void;
  /* why remote socket id closed (ssh's last line), or null */
  sockError(id: number): string | null;
  sockClose(id: number): void;
  /* The executable is named edwinclient; an initial edwind connection, if attached. */
  client(): boolean;
  edwind(): [address: string, id: number] | null;
  /* the window: its size and theme (null in a terminal), the model as JSON, and actions */
  guiSize(): { cols: number; rows: number; grid: number; theme?: 'light' | 'dark'; fontPx: number; fontOverride: boolean; maxFontPx: number; primarySelection: boolean } | null;
  guiDraw(json: string): void;
  guiAction(name: string, arg?: string): void;
  guiLoadImage(request: number, path: string): void;
  workerCount(): number;
  workerCreate(source: string, receive: (data: unknown, error?: string) => void): number | null;
  workerPost(id: number, data: unknown, transfer?: unknown[]): void;
  workerTerminate(id: number): void;
  /* child processes (native/src/proc.rs): ARGV run as it is, never through a shell, in a session of its own
     with only its three descriptors; output, error and exit reach __native.handlers.proc. procSpawn throws
     when it cannot run (no such program or directory, 64 already running). env changes the inherited
     environment (null removes a name); past timeout ms it gets TERM, then KILL; past maxBytes of output and
     error it is killed; output that is not UTF-8 ends it with an error unless lossy; merge sends its error
     into its output. procWrite queues text for its input (false once that is closed); procKill signals its
     still-owned process group (false when no longer owned). Linux/macOS clean the group on leader exit
     even if descendants closed all pipes. */
  procSpawn?(argv: string[], opts?: EdProcSpawnOptions): number;
  procOpenCwd?(path: string, canonical: string): number;
  procCwdValid?(id: number): boolean;
  procCwdRevision?(id: number): string | null;
  procCloseCwd?(id: number): void;
  procPinsAvailable?(): boolean;
  procStartGateAvailable?(): boolean;
  procPid?(id: number): number | null;
  procWrite?(id: number, text: string): boolean;
  procCloseStdin?(id: number): void;
  procKill?(id: number, signal?: EdProcSignal): boolean;
  procList?(): { id: number; pid: number; argv: string[] }[];
  /* the desktop's opener (native/src/open.rs): xdg-open TARGET once it passes the checks, not waited for;
     null when it has started, else why not */
  openExternal?(target: string, confirmed?: boolean): string | null;
  /* tree-sitter (native/src/syntax.rs), with the grammars of the package's bundle (nix/grammars.nix), each named
     as there (rust, python, c_sharp, ...), never by a path. synLoad loads NAME's grammar and gives its query
     kinds (highlights, injections, locals, tags); synParse parses TEXT with it and gives the tree's number (at
     most 256 kept until synFree); synQuery runs the grammar's KIND query over the tree between string indices
     START and END, its captures four numbers each: the index in names, start, end, the pattern (with MATCHES
     true also matches, a number per capture its match's captures share); synNodes gives the extents of the
     named nodes holding START..END, innermost first, two numbers each. Each throws
     why it cannot (no such grammar, a library that does not load, an ABI version tree-sitter does not read, a
     parse or query past 1 s). The highlights may come from a tree not yet parsed from the last edits, and there are
     none before the first parse is done, for which synParse waits only with WAIT; the rest waits for the parse */
  synLoad?(name: string): string[];
  synParse?(name: string, text: string, wait?: boolean): number;
  synQuery?(tree: number, kind: string, start?: number, end?: number, matches?: boolean): { names: string[]; captures: number[]; matches?: number[] };
  synNodes?(tree: number, start: number, end?: number): number[];
  synFree?(tree: number): boolean;
  /* the tree's text changed, DEL code units at POS replaced by INS, and the tree parsed again from itself, in a
     thread when that takes longer than a key may (an edit beside a surrogate pair's half is widened to the whole
     character); throws when the edit is not in the tree's text */
  synEdit?(tree: number, pos: number, del: number, ins: string): void;
}
type EdProcSignal = 'TERM' | 'KILL' | 'INT' | 'HUP' | 'QUIT' | 'STOP' | 'CONT' | 'USR1' | 'USR2';
interface EdProcSpawnOptions {
  cwd?: string;
  cwdHandle?: number;
  startGate?: boolean;  // hold a checked compile until one write('go\n') followed by closeStdin()
  waitGroup?: boolean;  // verify process-group cleanup before reporting exit
  pin?: { executable: string; cwd: string };
  env?: Record<string, string | null>;
  clearEnv?: boolean;
  timeout?: number;
  maxBytes?: number;
  lossy?: boolean;
  rawStdout?: boolean;   // one code unit per output byte; stderr is still text
  merge?: boolean;
  pty?: [cols: number, rows: number];
}
/* How a child ended: after all of its output. code is null when a signal ended it; error says why Edwin
   stopped it (output that is not UTF-8). */
interface EdProcExit {
  code: number | null;
  signal: string | null;
  signalNumber?: number;
  groupComplete?: boolean;  // requested waitGroup succeeded; false if cleanup could not be verified
  timedOut: boolean;
  truncated: boolean;
  stdoutComplete?: boolean;
  error?: string;
}
/* __native: what the shell's event loop calls (prelude.ts); main.ts sets the handlers. */
interface EdNativeLoop {
  handlers: {
    input: ((s: string) => void) | null;
    signal: ((name: string) => void) | null;
    sock: ((id: number, line: string | null) => void) | null;
    proc: EdNativeProcHandler | null;
    gui?: ((json: string) => void) | null;
  };
  /* run the due timers; milliseconds to the next (-1: none) */
  tick(): number;
  freeze(): void;
  thaw(): void;
  next(): number;
  input(s: string): void;
  signal(name: string): void;
  sock(id: number, line: string | null): void;
  proc: EdNativeProcHandler;
  syntax(trees: number[]): void;
  gui(json: string): void;
}
type EdNativeProcHandler = (id: number, ...event: Parameters<EdHostProcHandler>) => void;
/* host-native.ts's module: the host, and the path helpers main.ts uses. */
interface EdNativeHostModule {
  createHost(opts?: { storage?: EdHostStorage; dark?: boolean }): EdHost;
  /* For a frame attached over ssh: give it the file GIVEN, and the true name of one given (reach checks it again). */
  handOver(given: string, dropped?: boolean): string;
  handed(name: string): string | null;
  reach(name: string): string;
  runSsh(dest: string, port: string, command: string, input: number | null, generation: number,
    onOutput: (stdout: string) => void, register: (cancel: () => void, authorizeCommit?: () => void) => void,
    keepInput: boolean, rawStdout?: boolean, stagedWrite?: boolean, streamStdout?: boolean): Promise<EdProgramResult>;
  resolve(name: string): string;
  truename(name: string): string;
  label(p: string): string;
  env(k: string): string | null;
  join(a: string, b: string): string;
  protectAgentCredential(path: string): void;
  isAgentCredential(path: string): boolean;
  dirname(p: string): string;
  readonly HOME: string;
  readonly CONFIG_DIR: string;
  readonly STATE_DIR: string;
  readonly CWD: string;
}
/* term.ts: the terminal's encoder (model to escape sequences) and decoder (bytes to display events). */
type EdColorMode = 'truecolor' | '256' | '16' | string;
interface EdTermEncoder {
  readonly color: EdColorMode;
  defaultColors: boolean;
  enter(): string;
  leave(): string;
  invalidate(): void;
  draw(m: EdDisplayModel): string;
  clipboard(s: string): string;
  title(s: string): string;
  bell(): string;
}
/* A decoded terminal event: a display event, or a reply to a query (the background colour, DA1). */
/* a reply to a query term.ts sent: the kitty keyboard flags, the background colour, the primary device attributes,
   the colour scheme (also sent unasked when it changes) */
type EdTermEvent = EdDisplayEvent | { type: 'reply'; kind: 'kitty'; value: number } | { type: 'reply'; kind: 'background' | 'da1'; value: string }
  | { type: 'reply'; kind: 'scheme'; value: 'dark' | 'light' };
interface EdTermDecoder {
  feed(text: string): EdTermEvent[];
  pending(): boolean;
  flush(): EdTermEvent[];
}
interface EdTermApi {
  encoder(opts?: { color?: EdColorMode; defaultColors?: boolean }): EdTermEncoder;
  decoder(): EdTermDecoder;
  colorMode(env: { COLORTERM?: string; TERM?: string; TERM_PROGRAM?: string }): EdColorMode;
  to256(rgb: [number, number, number]): number;
  to16(rgb: [number, number, number]): number;
  b64(s: string): string;
}
/* gui.ts: the window instead of the terminal (edwin --gui). */
interface EdGuiScreen {
  backend: EdDisplayBackend & { clipboard: EdDisplayClipboard };
  restoreFont(host: EdHost): void;
  bindScaleKeys(): void;
  theme(): 'light' | 'dark' | null;
  iconify(): void;
}
interface EdGuiApi {
  screen(): EdGuiScreen;
  installSettings(): void;
  handle(json: string, frame: EdFrame, on: { close(): void; drop(path: string): void; input?(ev: EdDisplayEvent): void }): void;
  keydown(ev: { key: unknown; code?: unknown; ctrlKey?: unknown; altKey?: unknown; shiftKey?: unknown; metaKey?: unknown; altGraph?: unknown }): EdKeyEvent;
  withWidths(m: EdDisplayModel): EdDisplayModel;
}

/* The artifact runtime on claude.ai (ai.ts): present only inside an artifact; check typeof claude first. */
interface EdClaudeRuntime {
  use(capability: string): Promise<unknown>;
  [field: string]: unknown;
}

/* ---------- globals ----------
   Set by the file named; read by the files after it in the load order (README: scheme runtime text
   editor-core editor-prims evil-core pool complete extras stack ai evil-ex markdown markdown-outline notes dired brain proc vc ot sync display,
   after host-browser.ts or the Node or native host). Module objects are typed as present: the readers that
   may run before them check globalThis.X first. */

type EdwinEmbedMode = 'markdown' | 'text' | 'scheme';
type EdwinEmbedKeys = 'plain' | 'evil' | 'emacs';
interface EdwinEmbedOptions {
  text: string;
  mode: EdwinEmbedMode;
  keys: EdwinEmbedKeys;
  strudel?: { library?: string };
}
interface EdwinEmbedBuffer { getText(): string; destroy(): void }
declare var Edwin: {
  mount(element: HTMLElement, options?: Partial<EdwinEmbedOptions>): EdwinEmbedBuffer;
};
declare var EdSharedHtml: {
  makeBundle(js: (basename: string) => string, scm: (filename: string) => string): string;
  serialize(bundle: string, options: EdwinEmbedOptions): string;
};
/* Supplied by the embed bundle wrapper, not by the page. */
declare function createEmbedScheme(mode?: 'gen'): typeof globalThis & { widgets: typeof EdWidgetParser };
declare function loadEmbedCore(globals: typeof globalThis, modal: boolean): void;
declare const embedSources: Readonly<Record<string, string>>;

/* scheme.ts: the Scheme object; SCHEME_MODE ('gen') and SCHEME_SHADOW_STACK (false) are read at load */
declare var Scheme: SchemeApi;
declare var SCHEME_MODE: 'gen' | 'direct' | undefined;
declare var SCHEME_SHADOW_STACK: boolean | undefined;
declare var SCHEME_PRIMITIVE_SOURCES: boolean | undefined;
/* runtime.ts */
declare var L: LispApi;
/* text.ts */
declare var Rope: RopeConstructor;
/* the sources of scheme.ts, runtime.ts and text.ts, for the workers (pool.ts) */
declare var schemeSource: string;
declare var runtimeSource: string;
declare var ropeSource: string;
/* host-browser.ts, host-node.cts, native boot.ts */
declare var EdHost: EdHost;
/* editor-core.ts */
declare var Ed: EdApi;
declare var EdStartScreen: { show(): EdBuffer | false };
/* evil-core.ts, evil-ex.ts */
declare var EvilCore: EvilCoreApi;
declare var EvilEx: EvilExApi;
/* pool.ts: the pool; in a worker, the codec, the prims, the job table; without Ed, the worker module */
declare var EdPool: EdPoolApi;
declare var EdCodec: EdCodecApi | null;
declare var EdPrims: EdPrimsApi;
declare var JOBS: Record<string, EdPoolJobFn>;
declare var EdPoolWorker: object;   // server/worker.mts consumes it across the vm boundary
/* complete.ts, stack.ts */
declare var Complete: CompleteApi;
declare var Yas: YasApi;
declare var Stack: EdModuleExports & {
  projectScope(b: EdBuffer): EdProjectScope;
  projectFiles(scope: EdProjectScope, ctx: EdJobContext, publish: EdProjectPublish): Promise<EdProjectInventory>;
  displayPath(path: string): string;
};
/* ai.ts, markdown.ts, brain.ts */
declare var EdAI: EdModuleExports;
declare var Notes: NotesApi;
declare var Markdown: EdModuleExports & {
  MD: { gen: number };
  linkAt(b: EdBuffer, p: number): { kind: string; s: number; e: number; target: string } | null;
  openLink(target: string): Promise<void>;
  isMarkdown(b: EdBuffer | null | undefined): boolean;
  headingLevel(b: EdBuffer, lineStart: number): number;
  headingOnLine(b: { rope: Rope; ver?: number }, lineStart: number, lineEnd: number, line: string): number;
  headingIdPosition(b: { rope: Rope; ver?: number }, start: number, id: string): number;
  headingIdentifier(line: string): string | null;
  reveal(b: EdBuffer, pos: number): boolean;
  fenceBounds(b: EdBuffer, lineStart: number): { start: number; end: number } | null;
  inFence(b: { rope: Rope; ver?: number; _mdf?: unknown; _mdfm?: unknown }, lineStart: number): boolean;
};
declare var Brain: BrainApi;
declare var Vc: VcApi;
declare var VcDiff: VcDiffApi;
declare var VcView: VcViewApi;
/* lsp-rpc.ts */
declare var LspRpc: LspRpcApi;
/* editorconfig.ts */
declare var EditorConfig: EditorConfigApi;
/* ot.ts */
declare var EdOT: EdOTApi;
/* ai.ts reads it (also as window.claude) */
declare var claude: EdClaudeRuntime;

/* native: the shell's natives and shipped Scheme (natives.rs), prelude.ts's loop, the modules */
declare var __n: EdNatives;
declare var __native: EdNativeLoop;
declare var EdNativeHost: EdNativeHostModule;
declare var EdTerm: EdTermApi;
declare var EdGui: EdGuiApi;
/* boot.ts: how far the startup got (the snapshot holds 'booted'), the core files; main.ts: edwinclient's boot is edwind's */
declare var EdBooted: 'loaded' | 'booted' | undefined;
declare var EdBootAttach: boolean | undefined;
declare var EdNativeFiles: string[] | undefined;

type EdDirectoryArgs = [SchemeValue, string, false];
type EdFileTarget = EdDirectoryArgs | (() => EdBuffer | Promise<EdBuffer | false | null> | false | null) | null;

interface EdFileNameReader {
  (prompt: string, base?: string): Promise<string> | null;
  prepare(prompt: string, base?: string): {
    initial?: Promise<void>;
    read(): Promise<string>;
    selection?(): SchemeForeign | undefined;
    close(): void;
  } | null;
}
