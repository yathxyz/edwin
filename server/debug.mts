// The debugger, the inspector and introspection of the server image (spec §4.7 R4.35, R4.37; §4.9
// R4.48, R4.50).
//
// A condition no handler takes suspends its thread at the signal point when debug-on-error is true
// (commands run for a frame; false for CLI calls, R13.10, and background threads, which log).
// A stopped command owns a private backtrace view, displayed in the calling frame.
// Saved errors have separate views and never replace a live stop. The keys of backtrace-mode
// (debug.scm) run server commands that
// use the frame bound to the displayed row: RET locals, e eval in the frame's environment, v inspect
// a local, r invoke a restart, c continue a continuable condition, q abort. Everything else goes on
// meanwhile: the thread is parked, its buffers released, other threads and clients served.
//
// The inspector (*Inspector*) walks records, pairs, vectors, hash tables, buffers, threads, clients,
// procedures and plain host objects, numbered so a part can be entered and the path popped. apropos,
// find-definition, room, list-threads and list-clients render their own special buffers. The primitive
// registry (R4.48) lists every JS primitive with its arity, documentation, where it runs and its source
// line in src or server; `edwind --primitives` prints it as JSON.
import fs from 'node:fs';
import { threadLayout } from './thread-layout.mts';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';
import { ProtoError, isObj } from './proto.mts';
import { randomId } from './journal.mts';
import { Aborted, Thread, jsonToScheme } from './threads.mts';
import type { Restart, Resume, SchemeGen, SchemeSymbol } from './threads.mts';
import type { By, CallCtx, CallResult, DebugStopReceipt, DisplayMsg, SchemeLocation } from './proto.mts';
import { Client } from './session.mts';
import type { SBuf } from './buffers.mts';
import type { Ed as Edwin, Lisp, Log, SchemeValue, Server } from './main.mts';

/* The evaluator S of src (scheme.ts), outside this program's types like the rest of L. */
type Scheme = Lisp['S'];
interface EdDebugFact { fields: (string | number | boolean)[]; children?: () => Iterable<EdDebugFact> }
interface DebugFrame {
  index: number; name: string; loc: SourceLoc | null; paused: boolean;
  locals: () => Iterable<EdDebugFact>;
}
interface DebugPages {
  readonly aproposLimit: number;
  aproposText(pattern: string, rows: Iterable<string[]>, count?: number): string;
  duringDebugLayout<T>(run: () => T): T;
  withDebugPage<T>(rows: Iterable<EdDebugFact>, render: (page: SchemeValue) => T, check: () => void): T;
  debugLocal(name: string, value: SchemeValue, limit: number): EdDebugFact;
  renderDebugFrames(style: 'daemon', header: string, frames: Iterable<DebugFrame>,
    decorate: (page: SchemeValue) => SchemeValue, check: () => void): { text: string; point: number; rows: Map<number, number> };
  renderInspector(style: 'daemon', title: string, depth: number, page: number, more: boolean,
    parts: readonly Part[], line: string, check: () => void, call: (name: string, ...args: SchemeValue[]) => SchemeValue,
    explicit?: boolean, partsExhausted?: boolean): { text: string; point: number; rows: Map<number, number>; warning?: number };
}
export type SourceLoc = SchemeLocation;
function sourceFor(owner: Client, loc: SourceLoc | null) {
  return loc?.binding && loc.binding.owner !== owner.sourceOwner ? { ...loc, binding: undefined } : loc;
}
/* The parts of a procedure the debugger reads: compound procedures have a scope (parameter name -> frame slot). */
interface FrameScope { parent: FrameScope | null; names: Map<SchemeSymbol, number> }
export interface SchemeProc { procName?: string; scope?: FrameScope }
/* One entry of S.conditionBacktrace, innermost first. */
export interface StackFrame { proc: SchemeProc | null; scope?: FrameScope | null; frame: SchemeValue[] | null; loc: SourceLoc | null }
/* What a thread yields to stop in the debugger (S.Suspend). */
type StepMode = 'into' | 'over' | 'out' | 'continue';
interface StepPause {
  reason: 'step' | 'break' | 'breakpoint';
  loc: SchemeLocation | null;
  proc: SchemeValue;
  environment: SchemeValue;
  locals: Map<string, SchemeValue>;
  localsTruncated: boolean;
  frames: StackFrame[];
  step(mode: StepMode): void;
}
export interface Suspension { condition: SchemeValue; continuable: boolean }
type Part = [string, SchemeValue];
const INSPECT_PAGE_SIZE = 64;
const INSPECT_DEPTH = 16, INSPECT_PARTS = 1024;
interface InspectionBudget { left: number }
// Legacy hooks can return a generator. Advance that generator, not overridden iterator methods.
const { next: nextReportPart, return: closeReport } = (function* (): Generator<unknown, void> {})();

/* Pull one page and a lookahead entry; Prev and popping a child keep their visited pages. */
class Inspection {
  private readonly iterator: Iterator<Part>;
  private readonly pages: Part[][] = [];
  private pending: Part | undefined;
  private page = 0;
  readonly object: SchemeValue;
  readonly title: () => string;
  readonly line: string;
  readonly budget: InspectionBudget;
  readonly explicit?: () => Inspection;
  constructor(object: SchemeValue, title: () => string, parts: Iterable<Part>, budget: InspectionBudget,
      line = '', explicit?: () => Inspection) {
    this.object = object; this.title = title; this.line = line; this.budget = budget; this.explicit = explicit;
    this.iterator = parts[Symbol.iterator]();
    this.pending = this.pull();
    this.pullPage();
  }
  get index(): number { return this.page; }
  get offset(): number { return this.page * INSPECT_PAGE_SIZE; }
  get parts(): Part[] { return this.pages[this.page]; }
  get more(): boolean { return this.page + 1 < this.pages.length || this.pending !== undefined; }
  private pull(): Part | undefined {
    if (!this.budget.left) return;
    const next = this.iterator.next();
    if (!next.done) {
      this.budget.left--;
      return next.value;
    }
  }
  private pullPage(): void {
    const parts: Part[] = [];
    while (parts.length < INSPECT_PAGE_SIZE && this.pending) {
      parts.push(this.pending);
      this.pending = this.pull();
    }
    this.pages.push(parts);
  }
  turn(direction: 1 | -1): void {
    if (direction === -1) { if (this.page > 0) this.page--; }
    else if (this.more && ++this.page === this.pages.length) this.pullPage();
  }
}
interface Inspector {
  name: string; path: Inspection[]; check?: () => void; source?: Session;
  display?: Omit<DebugView, 'start' | 'count'> & { parts: readonly Part[]; warning?: number; run?: () => Inspection };
}
export interface AproposItem { name: string; kind: 'command' | 'function' | 'variable' | 'macro'; where: string; doc: string }
export interface DefinitionLocation { file: string | null; line: number | null; col?: number; kind: 'procedure' | 'primitive' | 'macro' }
export type RoomInfo = { heapUsedMiB: number; heapTotalMiB: number; rssMiB: number; externalMiB: number; buffers: number; chars: number; journalBytes: number; threads: number; clients: number; imageEntries: number };
export interface ClientInfo { cid: string | null; kind: string | null; device: string | null; session: string | null; buffers: string[] }
export interface PrimitiveEntry { name: string; args: string; doc: string; where: string; command: boolean; blocking: boolean; source: string | null }

export const name = 'debug';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const EDWIN = path.join(HERE, '..');
const SCM_FILE = path.join(HERE, '..', 'scm', 'debug.scm');
const SERVER_BY: By = { kind: 'server' };
export const BACKTRACE = '*Backtrace*', INSPECTOR = '*Inspector*', CLIENTS = '*Clients*', APROPOS = '*Apropos*';

/* A read-only special buffer the server renders, shared as name:NAME (image.mts does the same for *image-log*).
   TEXT replaces its contents as one server batch; CLIENT (if any) is told to display it. Returns the SBuf. */
export async function showSpecial(server: Server, bufName: string, text: string, client: Client | null | undefined, point?: number): Promise<SBuf> {
  const { Ed, buffers } = server;
  const id = 'name:' + bufName;
  const mode = bufName === BACKTRACE ? 'backtrace-mode' : 'special-mode';
  let sb = buffers.byId.get(id);
  if (!sb) {
    const ed = Ed.getBufferCreate(bufName);
    ed.mode = mode;
    ed.readOnly = true;
    sb = buffers.resolve(id, false) as SBuf;
    sb.readOnly = 'server special buffer';
  }
  // A journal restored from an older daemon can already have created the special buffer.
  sb.special = true;
  const modeChanged = sb.ed.mode !== mode;
  sb.ed.mode = mode;
  if (!sb.readOnly) sb.setReadOnly('server special buffer');
  else if (modeChanged) buffers.sendMeta(sb);
  await buffers.replaceText(sb, text, SERVER_BY);
  sb.savedText = sb.text; sb.savedHash = null; // a rendering is never "modified"
  if (client && !client.closed) client.send({ t: 'display', buf: sb.id, how: 'other-window', point });
  return sb;
}
const pad = (s: unknown, n: number) => String(s).padEnd(n);
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const inline = (s: string, n: number) => clip(s, n).replace(/[\r\n]/g, ' ');
const viewId = (name: string) => 'name:' + name;
const privateView = /^name:\*(?:Backtrace (?:error )?|Inspector |Threads )\d+\*$/;
const backtraceView = (id: string | undefined): id is string => !!id?.startsWith('name:*Backtrace ') && privateView.test(id);
const FRAME_PAGE = 32;
const THREAD_PAGE = 32;
const threadField = (s: string, limit: number) => clip(s, limit).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ');
const threadActions = ['threads-interrupt', 'threads-visit', 'threads-debug', 'threads-next-page', 'threads-previous-page'] as const;
const noThreadReceipt = () => new ProtoError('bad_request', 'This action requires the current thread report receipt');
const LAYOUT_THREAD = 'debugger-layout';
const noReceipt = () => new ProtoError('bad_request', 'This action requires the current debugger stop receipt');
const interactiveActions = [
  ['debugger-show-locals', 'locals'], ['debugger-eval-in-frame', 'eval'],
  ['debugger-inspect-local', 'inspect'], ['debugger-visit-source', 'source'],
  ['debugger-continue-command', 'continue'],
  ['debugger-abort-command', 'abort'], ['debugger-step-into', 'into'],
  ['debugger-step-over', 'over'], ['debugger-step-out', 'out'],
  ['debugger-next-page', 'next'], ['debugger-previous-page', 'previous'],
] as const;
interface DebugView { sb: SBuf; ver: number; start: number; count: number; rows: Map<number, number>; receipt: DebugStopReceipt }
interface BoundView { s: Session; view: DebugView; check(): void }
interface ThreadRow { id: number; buffer?: WeakRef<SBuf>; suspended: boolean; stop?: DebugStopReceipt }
interface ThreadReport {
  sb: SBuf;
  display?: { ver: number; edVer: number; start: number; ids: number[]; rows: Map<number, ThreadRow>; receipt: DebugStopReceipt };
}

/* Debugger views are transient, not part of the daemon's saved image or buffer journals. */
function createView(server: Server, name: string, mode: string): SBuf {
  const ed = server.Ed.getBufferCreate(name);
  ed.mode = mode;
  ed.readOnly = true;
  const sb = server.buffers.create({ id: viewId(name), jid: randomId(), name, file: null, text: '', special: true });
  sb.readOnly = 'server special buffer';
  sb.history.start(0, sb.text, { at: Date.now(), by: null });
  return sb;
}

function displayView(sb: SBuf, client: Client | null, point?: number, debuggerInfo?: DisplayMsg['debugger']): void {
  client?.send({ t: 'display', buf: sb.id, how: 'other-window', point, debugger: debuggerInfo });
}

/* ---------- the debugger ---------- */
class Session {
  private static nextStop = 1;
  declare dbg: Debugger;
  declare S: Scheme;
  declare thread: Thread;
  declare cond: SchemeValue;
  declare continuable: boolean;
  declare frames: StackFrame[];
  declare restarts: Restart[];
  declare pause: StepPause | null;
  readonly generation: string | null;
  readonly evaluation: string;
  view: DebugView | null = null;
  private commands?: Set<Thread>;
  declare active: boolean;
  readonly owner: Client | null;
  readonly viewName: string;
  constructor(dbg: Debugger, thread: Thread, condition: SchemeValue, continuable = false, active = true, pause: StepPause | null = null) {
    this.dbg = dbg; this.S = dbg.S;
    this.thread = thread; this.cond = condition; this.continuable = continuable;
    this.pause = pause; this.active = active;
    this.generation = pause ? `stop:${Session.nextStop++}` : null;
    this.evaluation = `eval:${thread.id}`;
    this.owner = thread.client ?? dbg.frameFor(thread);
    this.viewName = `*Backtrace ${active ? '' : 'error '}${thread.id}*`;
    if (pause) {
      this.frames = [{ proc: pause.proc, frame: null, loc: pause.loc }, ...pause.frames];
    } else {
      this.frames = this.S.conditionBacktrace(condition) || [];
    }
    this.restarts = [];
    if (active && !pause) for (let n = thread.ts.restarts; n; n = n.next) this.restarts.push(n.r);
  }
  trackCommand(thread: Thread): void {
    const commands = this.commands ??= new Set();
    commands.add(thread);
    const stop = thread.frame?.onClose(() => thread.revoke());
    const release = () => { commands.delete(thread); stop?.(); };
    void thread.done.then(release, release);
  }
  releaseCommand(thread: Thread): void { this.commands?.delete(thread); }
  cancelCommands(): void {
    this.dbg.releaseInspection(this);
    const commands = this.commands;
    this.commands = undefined;
    if (commands) for (const thread of commands) thread.revoke();
  }
  report(): string {
    if (this.pause) return `Stopped at ${clip(this.pause.loc?.file || '<input>', 512)}:${this.pause.loc?.line ?? '?'}`;
    return this.S.liveErrorMessage(this.cond);
  }
  conditionName(): string { return this.pause?.reason ?? this.S.liveConditionKind(this.cond) ?? 'error'; }
  frame(n: number): StackFrame { const f = this.frames[n]; if (!f) this.dbg.fail(`No stack frame ${n}`); return f; }
  /* The locals of frame N: [[name, value], ...] by parameter name (R4.35). */
  *locals(n: number, bounded = false): Generator<[string, SchemeValue], boolean> {
    const f = this.frame(n);
    if (n === 0 && this.pause) {
      if (bounded) {
        yield* this.pause.locals;
        return this.pause.localsTruncated;
      }
      const { scope, frame } = this.pause.environment;
      return yield* this.S.debugLocals(scope, frame, false);
    }
    const scope = f.scope ?? (f.frame && f.proc && Object.getOwnPropertyDescriptor(f.proc, 'scope')?.value);
    return yield* this.S.debugLocals(scope, f.frame, bounded, false);
  }
  environment(n: number): SchemeValue | null {
    if (n === 0 && this.pause) return this.pause.environment;
    const f = this.frame(n);
    const scope = f.scope ?? f.proc?.scope;
    return scope && f.frame ? new this.S.Environment(scope, f.frame) : null;
  }
  header(): SchemeValue[] {
    const t = this.thread;
    const restarts = this.restarts.slice(0, FRAME_PAGE).map((r, i) =>
      [i, inline(r.name ? r.name.name : 'anonymous', 80), inline(this.S.restartReport(r), 512)]);
    return [this.pause ? 'step' : this.active ? 'condition' : 'saved', inline(this.conditionName(), 128),
      clip(this.report(), 4096), t.id, inline(t.name, 128), t.kind,
      t.client ? `${t.client.kind} ${t.client.cid!.slice(0, 8)}` : false, this.continuable, restarts, !!this.frames.length];
  }
  *frameFacts(start: number): IterableIterator<DebugFrame> {
    for (let i = start, end = Math.min(this.frames.length, start + FRAME_PAGE); i < end; i++) {
      const { proc, loc } = this.frames[i];
      yield { index: i, name: clip(this.S.debugProcName(proc), 80), loc, paused: i === 0 && !!this.pause,
        locals: () => this.localFacts(i, 40) };
    }
  }
  *localFacts(n: number, limit: number): IterableIterator<EdDebugFact> {
    const locals = this.locals(n, true);
    let local = locals.next();
    for (; !local.done; local = locals.next()) {
      const [k, v] = local.value;
      if (limit === 40 && v === undefined) yield { fields: [inline(k, 64), false] };
      else yield this.dbg.pages.debugLocal(limit === 40 ? inline(k, 64) : k, v === undefined ? false : v, limit);
    }
    if (local.value) yield { fields: ['…', false] };
  }
}

export class Debugger {
  // host-node.cts loads scheme-dev in this process with vm.runInThisContext.
  readonly pages = (globalThis as typeof globalThis & { EdSchemeDev: DebugPages }).EdSchemeDev;
  declare server: Server;
  declare S: Scheme;
  declare L: Lisp;
  declare Ed: Edwin;
  declare log: Log;
  declare sessions: Map<number, Session>;
  private readonly savedViews = new WeakMap<Client, Session>();
  private readonly viewOwners = new Map<string, Client>();
  private readonly principalViews = new Map<string, string>();
  private readonly liveViews = new Set<number>();
  private readonly values = new WeakMap<Client, Map<string, { value: SchemeValue }>>();
  private readonly replValues = new WeakMap<Client, { rid: string; value: SchemeValue }>();
  private readonly errors = new WeakMap<Client, Map<string, Session>>();
  private readonly inspectors = new WeakMap<Client, Inspector>();
  private nextInspectorId = 1;
  private readonly threadReports = new WeakMap<Client, ThreadReport>();
  private nextThreadReportId = 1;
  declare _sources: Map<string, string> | undefined;
  constructor(server: Server) {
    this.server = server; this.S = server.L.S; this.L = server.L; this.Ed = server.Ed; this.log = server.log;
    this.sessions = new Map(); // thread id -> Session
    this.server.buffers.on('killed', sb => this.onKilled(sb));
  }
  /* A frame to show the debugger in: the thread's own client when it is a frame, else the newest frame. */
  frameFor(t: Pick<Thread, 'client'>): Client | null {
    if (t.client) return t.client.kind === 'frame' && !t.client.closed ? t.client : null;
    let last = null; for (const c of this.server.clients) if (c.kind === 'frame' && !c.closed) last = c;
    return last;
  }
  wants(t: Thread | null): boolean { return !!t && !t.ts.unwinding && t.debugOnError && this.L.truthy(this.L.get('debug-on-error')) && this.frameFor(t) !== null; }
  async onSuspend(t: Thread, stopped: Suspension | StepPause): Promise<void> {
    const pause = stopped instanceof this.S.StepPause ? stopped as StepPause : null;
    const error = stopped as Suspension;
    const s = new Session(this, t, error.condition, error.continuable, true, pause);
    this.sessions.set(t.id, s);
    if (!this.liveViews.has(t.id)) {
      this.liveViews.add(t.id);
      const { viewName } = s;
      const close = () => {
        this.liveViews.delete(t.id);
        this.retire(viewName);
      };
      void t.done.then(close, close).catch(e => this.log.error('debugger', { error: e.message }));
    }
    this.log.info('debugger', { thread: t.id, condition: s.conditionName(), frames: s.frames.length });
    await this.showSession(s);
  }
  visitSource(owner: Client, loc: SourceLoc | null, frame?: CallCtx['editorFrame']): boolean {
    const source = sourceFor(owner, loc);
    if (!source?.binding || owner.kind !== 'frame' || owner.closed || frame?.closed)
      throw new this.S.SchemeError('user-error', 'Debugger source is unavailable or has changed', []);
    owner.send({ t: 'scheme-source', loc: source, checked: true, frame: frame?.id });
    return true;
  }
  private remember<T>(history: WeakMap<Client, Map<string, T>>, client: Client, rid: string, entry: T): void {
    let records = history.get(client);
    if (!records) history.set(client, records = new Map());
    records.delete(rid);
    records.set(rid, entry);
    // Source evaluations and saved errors have their own bounded history.
    if (records.size > 16) records.delete(records.keys().next().value!);
  }
  rememberValue(client: Client, rid: string, value: SchemeValue, repl: boolean): void {
    if (repl) this.replValues.set(client, { rid, value });
    else this.remember(this.values, client, rid, { value });
  }
  releaseValue(client: Client, rid: unknown): boolean {
    return this.replValues.get(client)?.rid === rid && this.replValues.delete(client);
  }
  rememberError(client: Client, rid: string, t: Thread, error: SchemeValue): void {
    this.remember(this.errors, client, rid, new Session(this, t, error, false, false));
  }
  inspectValue(client: Client, rid: unknown): Promise<SBuf> {
    const repl = this.replValues.get(client);
    const saved = typeof rid === 'string' && (repl?.rid === rid ? repl : this.values.get(client)?.get(rid));
    if (!saved) this.fail('This Scheme evaluation result is no longer retained');
    return this.inspect(saved.value, client);
  }
  showError(client: Client, rid: unknown): Promise<SBuf> {
    const saved = typeof rid === 'string' && this.errors.get(client)?.get(rid);
    if (!saved) this.fail('This Scheme evaluation error is no longer retained');
    const previous = this.savedViews.get(client);
    if (previous && previous !== saved) this.retire(previous.viewName);
    this.savedViews.set(client, saved);
    return this.showSession(saved);
  }
  private renderPolicy<T>(owner: Client | null, check: () => void,
      render: (call: (name: string, ...args: SchemeValue[]) => SchemeValue) => T): Promise<T | undefined> {
    const { S, L, pages, server: { threads: sched } } = this;
    if (!owner) return Promise.resolve(undefined);
    return sched.spawn(function* () {
      check();
      let output: T | undefined;
      try {
        output = pages.duringDebugLayout(() => render((name, ...args) => S.driveSync(S.applyG(L.get(name), args))));
      } catch { /* A broken layout must not consume the pause or create actionable rows. */ }
      check();
      return output;
    }, { kind: 'command', name: LAYOUT_THREAD, client: owner, buffer: this.Ed.E.minibuf,
      by: sched.byFor(owner), deadlineMs: 500, debugOnError: false }).done;
  }
  async showSession(s: Session, start = s.view?.start ?? 0, bound?: BoundView): Promise<SBuf> {
    const id = viewId(s.viewName), B = this.server.buffers, previous = s.view;
    if (s.owner) this.viewOwners.set(id, s.owner);
    const sb = B.byId.get(id) ?? createView(this.server, s.viewName, 'backtrace-mode'), before = sb.ed.ver;
    const check = () => {
      bound?.check();
      if (s.owner?.closed || s.view !== previous || sb.ed.ver !== before || !this.viewIsCurrent(s, sb)) throw noReceipt();
    };
    check();
    const facts = s.header(), dev = this.pages;
    const layout = await this.renderPolicy(s.owner, check, call => {
      const header = call('%debug-daemon-header', ...facts);
      if (typeof header !== 'string' || header.length > 32768 || !header.endsWith('\n') || /[\r\u2028\u2029]/.test(header)) this.fail('Invalid debugger header');
      return dev.renderDebugFrames('daemon', header, s.frameFacts(start), page => call('%debug-frame-lines', 'daemon', page), check);
    });
    check();
    const rows = layout?.rows ?? new Map<number, number>(), count = rows.size;
    const text = layout?.text ?? 'Debugger layout unavailable.\n';
    const replace = B.replaceText(sb, text, SERVER_BY, { plain: true }), ver = sb.ed.ver;
    if (previous && (previous.sb !== sb || previous.ver !== ver || previous.start !== start || previous.count !== count)) s.cancelCommands();
    await replace;
    if (!this.viewIsCurrent(s, sb) || sb.ed.ver !== ver || s.view !== previous) return sb;
    sb.savedText = text; sb.savedHash = null;
    if (!previous && s.generation && s.pause && s.owner)
      s.owner.send({ t: 'scheme-stop', evaluation: s.evaluation, rid: s.thread.rid ?? undefined,
        loc: sourceFor(s.owner, s.pause.loc), buf: sb.id, stop: s.generation, stopped: true });
    this.displaySession(s, sb, layout?.point ?? 0, start, rows);
    return sb;
  }
  private viewIsCurrent(s: Session, sb: SBuf): boolean {
    if (this.server.buffers.byId.get(sb.id) !== sb) return false;
    return s.active ? this.sessions.get(s.thread.id) === s && s.thread.state === 'suspended' && (!s.pause || s.thread.suspend === s.pause)
      : s.owner !== null && this.savedViews.get(s.owner) === s;
  }
  private displaySession(s: Session, sb: SBuf, point: number, start: number, rows: Map<number, number>): void {
    if (!s.owner || s.owner.closed) return;
    const count = rows.size;
    if (s.view?.sb !== sb || s.view.ver !== sb.ed.ver || s.view.start !== start || s.view.count !== count)
      s.view = { sb, ver: sb.ed.ver, start, count, rows, receipt: { rid: s.evaluation, stop: randomId(16) } };
    const { receipt } = s.view;
    displayView(sb, s.owner, point, s.pause ? receipt : { ...receipt, kind: s.active ? 'condition' : 'saved' });
  }
  /* Agent transcripts, drafts and chat views belong to the principal that made them, not to one
     connection. The record outlives a kill so no one else can take the name. */
  ownView(id: string, principal: string | undefined): void { if (principal) this.principalViews.set(id, principal); }
  mayList(client: Client | null, id: string): boolean {
    const principal = this.principalViews.get(id);
    return principal === undefined || client?.principal === principal;
  }
  canAccessView(client: Client | null, id: string): boolean {
    if (id === viewId(INSPECTOR) || !this.mayList(client, id)) return false;
    return !privateView.test(id) || this.viewOwners.get(id) === client;
  }
  checkViewAccess(client: Client, id: string): void {
    if (!this.canAccessView(client, id)) throw new ProtoError('no_buffer', `no buffer ${JSON.stringify(id)}`);
  }
  private retire(name: string): void {
    const id = viewId(name), B = this.server.buffers, sb = B.byId.get(id);
    if (sb) B.kill(sb);
    this.viewOwners.delete(id);
  }
  private onKilled(sb: SBuf): void {
    const owner = this.viewOwners.get(sb.id);
    if (!owner) return;
    this.viewOwners.delete(sb.id);
    for (const s of this.sessions.values()) if (s.view?.sb === sb) {
      s.cancelCommands();
      s.view = null;
      break;
    }
    const saved = this.savedViews.get(owner);
    if (saved && viewId(saved.viewName) === sb.id) {
      saved.cancelCommands();
      saved.view = null;
      this.savedViews.delete(owner);
    }
    const inspector = this.inspectors.get(owner);
    if (inspector && viewId(inspector.name) === sb.id) this.inspectors.delete(owner);
    if (this.threadReports.get(owner)?.sb === sb) this.threadReports.delete(owner);
  }
  disconnect(client: Client): void {
    for (const s of this.sessions.values()) if (s.owner === client) s.thread.kill();
    const saved = this.savedViews.get(client);
    if (saved) this.retire(saved.viewName);
    this.savedViews.delete(client);
    const inspector = this.inspectors.get(client);
    if (inspector) this.retire(inspector.name);
    this.inspectors.delete(client);
    const report = this.threadReports.get(client);
    if (report) this.retire(report.sb.name);
  }
  fail(msg: string): never { throw new this.S.SchemeError('error', msg, []); }
  visible(client: Client | null): Session[] {
    const sessions: Session[] = [];
    if (client) for (const s of this.sessions.values()) if (s.owner === client) sessions.push(s);
    return sessions;
  }
  private sessionByView(client: Client, buf: string): Session | undefined {
    const saved = this.savedViews.get(client);
    if (saved && viewId(saved.viewName) === buf) return saved;
    for (const s of this.sessions.values()) {
      if (s.owner === client && viewId(s.viewName) === buf) return s;
    }
  }
  private matchesView(client: Client, s: Session, view: DebugView, receipt: unknown): boolean {
    return !client.closed && s.owner === client && s.view === view && view.sb.ed.ver === view.ver &&
      this.viewIsCurrent(s, view.sb) && isObj(receipt) &&
      receipt.rid === view.receipt.rid && receipt.stop === view.receipt.stop;
  }
  private bindView(client: Client, buf: string | undefined, ctx: CallCtx): BoundView {
    if (!backtraceView(buf)) throw noReceipt();
    this.checkViewAccess(client, buf);
    const s = this.sessionByView(client, buf), view = s?.view, { debugStop, editorFrame } = ctx;
    if (!s || !view || editorFrame?.closed || !this.matchesView(client, s, view, debugStop)) throw noReceipt();
    return { s, view, check: () => {
      if (editorFrame?.closed || !this.matchesView(client, s, view, view.receipt)) throw noReceipt();
    } };
  }
  target(client: Client, id: number | undefined, buf: string | undefined, ctx: CallCtx): BoundView {
    const bound = this.bindView(client, buf, ctx);
    if (id !== undefined && id !== bound.s.thread.id) throw noReceipt();
    return bound;
  }
  killBacktrace(client: Client, buf: string, ctx: CallCtx): boolean {
    if (!backtraceView(buf)) return false;
    this.abort(this.bindView(client, buf, ctx).s);
    return true;
  }
  abortStop(client: Client, args: unknown[]): boolean {
    const [rid, buf, stop] = args;
    if (args.length !== 3 || typeof buf !== 'string') return false;
    const s = this.sessionByView(client, buf), view = s?.view;
    return !!s?.pause && !!view && this.matchesView(client, s, view, { rid, stop }) && s.thread.kill();
  }
  drop(t: Thread): void {
    const s = this.sessions.get(t.id); if (!s) return;
    this.sessions.delete(t.id);
    s.cancelCommands();
    if (s.generation) s.owner?.send({ t: 'scheme-stop', evaluation: s.evaluation, rid: t.rid ?? undefined,
      loc: null, buf: viewId(s.viewName), stop: s.generation, stopped: false });
  }
  /* The thread leaves the debugger: resumed (continue, a restart) or aborted. */
  leave(s: Session, how: Resume): void {
    if (this.sessions.get(s.thread.id) !== s || !this.server.threads.resumeThread(s.thread, how)) this.fail(`Thread ${s.thread.id} is no longer suspended`);
    this.drop(s.thread);
  }
  restart(s: Session, k: number, args?: SchemeValue[]): string {
    if (!s.active) this.fail('A saved backtrace has no active restarts');
    const r = s.restarts[k]; if (!r) this.fail(`No restart ${k}`);
    if (r === s.thread.abortRestart) return this.abort(s);
    this.leave(s, { throw: new this.S.Unwind(r.tag, r, args || []) });
    return r.name ? r.name.name : 'anonymous';
  }
  abort(s: Session): string {
    if (s.active) {
      if (this.sessions.get(s.thread.id) !== s || !s.thread.kill()) this.fail(`Thread ${s.thread.id} is no longer suspended`);
    } else if (s.owner && this.savedViews.get(s.owner) === s) {
      this.retire(s.viewName);
    }
    return 'abort';
  }
  continue_(s: Session, value: SchemeValue): boolean {
    if (!s.active) this.fail('A saved backtrace cannot be resumed');
    if (s.pause) { this.step(s, 'continue'); return true; }
    if (!s.continuable) this.fail('The condition is not continuable; use a restart or abort');
    this.leave(s, { value }); return true;
  }
  step(s: Session, mode: StepMode): void {
    if (!s.active) this.fail('A saved backtrace cannot be resumed');
    if (!s.pause) this.fail('The debugger is not stopped at a Scheme expression');
    s.pause.step(mode);
    this.leave(s, { value: undefined });
  }
  /* A debugger command uses the paused bindings, but not its output sink, handlers or restarts. */
  *inDynamics(s: Session, thunk: () => SchemeGen): SchemeGen {
    if (!s.active) return yield* thunk();
    const S = this.S, output = S.currentOutputPort.value;
    return yield* S.withThreadDynamics(s.thread.ts, function* () {
      const undo = S.bindDyn(S.currentOutputPort, output);
      try { return yield* thunk(); } finally { undo(); }
    });
  }
  /* Evaluate TEXT in the lexical environment of frame N, on a short-lived command thread for CLIENT. */
  async evalIn(s: Session | null, n: number, text: string, client: Client, ctx: CallCtx, bound?: BoundView): Promise<SchemeValue> {
    const { S, L } = this;
    const env = s?.environment(n) || S.globalEnvironment;
    const forms = L.readAll(text);
    function* evaluate(): SchemeGen { let v = S.UNSPEC; for (const f of forms) v = yield* S.evalInG(f, env); return v; }
    const dbg = this;
    const t = this.server.threads.spawn(function* () {
      bound?.check();
      return s ? yield* dbg.inDynamics(s, evaluate) : yield* evaluate();
    }, { kind: 'command', client, frame: ctx.editorFrame, rid: ctx.rid, name: 'debugger-eval',
      by: this.server.threads.byFor(client), deadlineMs: this.server.threads.deadlineFor(client), debugOnError: false });
    s?.trackCommand(t);
    return t.done;
  }

  async runInteractive(client: Client, cmd: string, action: typeof interactiveActions[number][1] | 'restart',
      args: unknown[], ctx: CallCtx, buf: string | undefined): Promise<CallResult> {
    const bound = this.bindView(client, buf, ctx), { s, view: { sb, start, rows }, check } = bound;
    if (action === 'next' || action === 'previous') {
      const page = start + (action === 'next' ? FRAME_PAGE : -FRAME_PAGE);
      if (page < 0 || page >= s.frames.length) return { value: false, msg: 'No more stack frames' };
      await this.showSession(s, page, bound);
      return { value: true };
    }
    const S = this.S, sched = this.server.threads, dbg = this;
    const rowAction = action === 'locals' || action === 'eval' || action === 'inspect' || action === 'source';
    const rope = sb.ed.rope, pos = Number.isSafeInteger(ctx.point) ? (ctx.point as number) - 1 : -1;
    const row = rowAction && pos >= 0 && pos < rope.length ? rows.get(rope.lineStart(rope.lineOf(pos))) ?? -1 : -1;
    if (rowAction && row < 0) throw new ProtoError('bad_request', 'Point is not on a stack frame');
    let msg: string | undefined;
    if (action === 'locals') {
      const dev = this.pages;
      return this.renderPolicy(s.owner, check, call => dev.withDebugPage(s.localFacts(row, 240), page => {
        const text = call('%debug-local-lines', page, '; ', ' = ');
        if (typeof text !== 'string' || text.length > 16384 || /[\r\n\u2028\u2029]/.test(text)) this.fail('Invalid debugger locals');
        return text;
      }, check)).then(text => {
        check();
        return { value: S.writePreview(S.UNSPEC), msg: text === '' ? 'No locals in this frame' : text ?? 'Debugger layout unavailable' };
      });
    } else if (action === 'source') {
      return { value: this.visitSource(client, s.frame(row).loc, ctx.editorFrame) };
    } else if (action === 'abort') {
      this.abort(s); msg = 'Aborted';
    } else if (action === 'continue') {
      this.continue_(s, S.UNSPEC); msg = 'Continued';
    } else if (action === 'into' || action === 'over' || action === 'out') {
      this.step(s, action);
    } else {
      if (action === 'restart' && !s.restarts.length) throw new ProtoError('bad_request',
        s.active ? 'No active condition restarts in this backtrace' : 'A saved backtrace has no active restarts');
      const prompt = args.length ? '' : await this.renderPolicy(s.owner, check, call => call('%debug-prompt', action));
      check();
      if (typeof prompt !== 'string' || prompt.length > 512 || /[\r\n\u2028\u2029]/.test(prompt))
        throw new ProtoError('bad_request', 'Debugger prompt unavailable');
      return sched.runCommand(client, cmd, [], ctx, buf, {
        track: thread => s.trackCommand(thread),
        *run(thread): SchemeGen {
          check();
          const answer = args.length ? args[0] : yield* sched.askG(thread, action === 'restart' ? 'number' : 'string', prompt, '');
          check();
          const text = String(answer);
          if (action === 'restart') {
            if (!text.trim() || !Number.isSafeInteger(Number(text))) dbg.fail('Please enter a restart number');
            // This checked command is about to consume the stop itself; only revoke its peers.
            s.releaseCommand(thread);
            return { value: S.writePreview(S.UNSPEC), msg: `Invoked restart ${dbg.restart(s, Number(text))}` };
          }
          if (action === 'inspect') {
            for (const [name, local] of s.locals(row)) if (name === text) {
              yield new S.Block(dbg.inspect(local === undefined ? false : local, client, undefined, check, s), 'the display');
              return { value: S.writePreview(S.UNSPEC) };
            }
            return dbg.fail(`No local named ${text} in this frame`);
          }
          const env = s.environment(row) || S.globalEnvironment, form = dbg.L.read(text);
          const value = S.writePreview(yield* dbg.inDynamics(s, () => S.evalInG(form, env)));
          return { value, msg: value };
        },
      });
    }
    return { value: S.writePreview(S.UNSPEC), msg };
  }

  /* ---------- the inspector ---------- */
  describe(x: SchemeValue, budget: InspectionBudget = { left: INSPECT_PARTS }): Inspection {
    const { S, Ed } = this, server = this.server;
    const make = (title: string, parts: Iterable<Part> = [], line = '', explicit?: () => Inspection) =>
      new Inspection(x, () => inline(title, 256), parts, budget, line, explicit);
    if (types.isProxy(x)) return make('#<object>');
    const read = S.inspectorGetter(x);
    if (read) return make('an accessor', [], '', () => this.describe(read(), budget));
    const slot = S.inspectorSlot as (obj: object, key: PropertyKey) => SchemeValue;
    const prop = (k: PropertyKey, o = x) => o && !types.isProxy(o) ? Object.getOwnPropertyDescriptor(o, k)?.value : undefined;
    const ids = (xs: unknown, key: 'id' | 'cid') => S.listOf(types.isSet(xs)
      ? Array.from(Iterator.from(Set.prototype.values.call(xs)).take(INSPECT_PAGE_SIZE), item => prop(key, item ?? false)) : []);
    const irritants = S.liveConditionIrritants(x);
    const condition = S.liveConditionKind(x);
    if (irritants && typeof condition === 'string') return make(`the condition ${clip(condition, 220)}`, [['report', S.liveErrorMessage(x)], ['irritants', irritants]]);
    if (x === S.NIL) return make('the empty list');
    if (x && typeof x === 'object' && S.Pair.has(x)) {
      let count = 0, title = 'a list';
      function* parts(): Generator<Part> {
        const seen = new Set<SchemeValue>();
        let p = x;
        while (p && typeof p === 'object' && S.Pair.has(p) && !seen.has(p)) {
          seen.add(p);
          yield [String(count++), slot(p, 'car')];
          p = slot(p, 'cdr');
        }
        title = `a list of ${count}${p === S.NIL ? '' : seen.has(p) ? ' (circular)' : ' (improper, tail ' + S.debugText(p, 120) + ')'}`;
        if (S.inspectorGetter(p)) yield ['tail', p];
      }
      return new Inspection(x, () => title, parts(), budget);
    }
    if (Array.isArray(x)) {
      return make(`a vector of ${x.length}`, S.debugVector(x) ? S.debugParts(x, slot) : (function* (): Generator<Part> {
        for (let i = 0; i < x.length; i++) yield [String(i), slot(x, i)];
      })());
    }
    if (types.isMap(x)) return make(`a hash table of ${Object.getOwnPropertyDescriptor(Map.prototype, 'size')!.get!.call(x)}`, S.debugParts(x));
    const record = S.debugRecordName(x);
    if (record !== undefined) return make(`a record of type ${clip(record, 220)}`, S.debugParts(x, slot));
    const proto = x && typeof x === 'object' ? Object.getPrototypeOf(x) : null;
    if (proto === S.Record.prototype) return make('a record');
    if (proto === S.RecordType.prototype) {
      const name = prop('name');
      return make(`the record type ${typeof name === 'string' ? clip(name, 220) : ''}`, [['fields', slot(x, 'fieldNames')]]);
    }
    if (Ed.bufferLive(x)) {
      const sb = server.buffers.ofEd(x);
      const point = prop('point'), mark = prop('pos', prop('_mark') ?? false), mode = prop('_mode'), name = prop('label');
      const parts: Part[] = [['size', prop('len', prop('rope') ?? false)], ['point', typeof point === 'number' ? point + 1 : false], ['mark', typeof mark === 'number' ? mark + 1 : false], ['mode', S.intern(typeof mode === 'string' ? mode : 'fundamental-mode')], ['read-only', !!prop('readOnly')], ['modified', !!prop('dirty')]];
      if (prop('path')) parts.push(['file', prop('path')]);
      if (sb) parts.push(['shared-id', prop('id', sb)], ['version', prop('ver', sb)], ['clients', ids(prop('clients', sb), 'cid')]);
      if (types.isMap(prop('locals'))) parts.push(['locals', prop('locals')]);
      return make(`the buffer ${typeof name === 'string' ? clip(name, 230) : ''}`, parts);
    }
    if (x && typeof x === 'object' && server.threads?.threads.get(prop('id')) === x) {
      const name = prop('name');
      return make(`the thread ${prop('id')} (${typeof name === 'string' ? clip(name, 200) : ''})`, [
        ...['id', 'name', 'kind', 'state', 'waiting', 'rid', 'runnableMs', 'remainingMs', 'startedAt'].map((k): Part => [k, prop(k)]),
        ['client', prop('cid', prop('client') ?? false)], ['held', ids(prop('held'), 'id')]]);
    }
    if (server.clients.has(x)) {
      const cid = prop('cid'), kind = prop('kind');
      return make(`the client ${typeof cid === 'string' ? cid.slice(0, 8) : ''} (${typeof kind === 'string' ? clip(kind, 80) : ''})`, [['cid', cid], ['kind', typeof kind === 'string' ? S.intern(kind) : false], ['device', prop('device')], ['session', prop('session') || false], ['buffers', ids(prop('buffers'), 'id')], ['closed', !!prop('closed')]]);
    }
    if (typeof x === 'function') {
      const parts: Part[] = [['kind', S.intern(typeof prop('params') === 'string' ? 'primitive' : 'compound')]];
      for (const [label, key] of [['parameters', 'params'], ['documentation', 'doc'], ['interactive', 'interactive'], ['definition', 'src']])
        if (Object.hasOwn(x, key)) parts.push([label, slot(x, key)]);
      parts.push(['where', prop('where') ?? 'both']);
      const loc = prop('loc') ?? false, file = prop('file', loc), line = prop('line', loc);
      if (typeof line === 'number') parts.push(['source', `${typeof file === 'string' ? clip(file, 220) : ''}:${line}`]);
      const name = S.debugProcName(x);
      return make(name === 'anonymous' ? 'an anonymous procedure' : `the procedure ${name}`, parts);
    }
    if (x && typeof x === 'object' && S.Sym.has(x)) {
      const name = prop('name');
      if (typeof name !== 'string') return make('a symbol', [['name', slot(x, 'name')]]);
      const box = S.globals.get(name), parts: Part[] = [], v = box && slot(box, 'value'), doc = S.gdoc.get(name);
      if (v !== undefined) parts.push(['value', v]);
      if (doc) parts.push(['documentation', doc]);
      if (typeof v === 'function') parts.push(['procedure', v]);
      return make(`the symbol ${clip(name, 240)}`, parts);
    }
    if (typeof x === 'string') return make(`a string of ${x.length}`, [], S.debugText(x, 512));
    const kind = typeof x === 'number' || typeof x === 'bigint' ? 'number' : typeof x === 'boolean' ? 'boolean'
      : x && typeof x === 'object' && S.Char.has(x) ? 'character' : null;
    if (kind) return make(`the ${kind} ${S.debugText(x, 200)}`);
    const title = S.debugText(x, 200);
    if (!x || typeof x !== 'object' || x === S.UNSPEC || x === S.EOF) return make(title);
    let hook: PropertyDescriptor | undefined;
    for (let p = x, depth = 0; p; p = Object.getPrototypeOf(p)) {
      if (depth++ > 8 || types.isProxy(p) || p === Ed.Buffer.prototype || p === Thread.prototype || p === Client.prototype)
        return make('#<object>');
      hook ??= Object.getOwnPropertyDescriptor(p, '__inspect');
    }
    if (hook?.get) {
      const get = hook.get;
      return make(title, [], '', () => this.describe(Reflect.apply(get, x, []), budget));
    }
    const fn = hook?.value;
    return make(title, [], '', typeof fn === 'function' ? () => this.describeHook(x, title, fn, budget) : undefined);
  }
  private describeHook(x: SchemeValue, fallback: string, hook: Function, budget: InspectionBudget): Inspection {
    const data = (obj: SchemeValue, key: PropertyKey) =>
      obj && typeof obj === 'object' && !types.isProxy(obj) ? Object.getOwnPropertyDescriptor(obj, key)?.value : undefined;
    const report = Reflect.apply(hook, x, []), raw = data(report, 'parts'), parts: Part[] = [];
    const limit = Math.min(INSPECT_PAGE_SIZE, budget.left);
    const add = (part: SchemeValue) => {
      const label = data(part, 0);
      parts.push([typeof label === 'string' ? inline(label, 80) : 'part', data(part, 1)]);
    };
    // Snapshot the report under the explicit action; no foreign iteration during layout or paging.
    if (limit && raw && !types.isProxy(raw)) {
      if (Array.isArray(raw)) {
        for (let i = 0; i < Math.min(limit, raw.length); i++) add(data(raw, i));
      } else if (types.isGeneratorObject(raw)) {
        while (parts.length < limit) {
          const entry = nextReportPart.call(raw);
          if (entry.done) break;
          add(entry.value);
        }
        if (parts.length === limit) closeReport.call(raw, undefined);
      }
    }
    const title = data(report, 'title'), line = data(data(report, 'lines'), 0);
    const truncated = parts.length === INSPECT_PAGE_SIZE && (!Array.isArray(raw) || raw.length > INSPECT_PAGE_SIZE);
    return new Inspection(x, () => typeof title === 'string' && title ? inline(title, 256) : fallback, parts, budget,
      (typeof line === 'string' ? inline(line, 420) : '') + (truncated ? ' [Truncated at 64 entries]' : ''));
  }
  private async showInspector(view: Inspector, client: Client, allowWarning = true): Promise<SBuf> {
    view.display = undefined;
    const page = view.path.at(-1)!, parts = page.parts;
    const depth = view.path.length, exhausted = page.budget.left === 0;
    const explicit = allowWarning && !!page.explicit;
    const id = viewId(view.name), B = this.server.buffers;
    this.viewOwners.set(id, client);
    const sb = B.byId.get(id) ?? createView(this.server, view.name, 'inspector-mode');
    let ver = sb.ed.ver;
    const check = () => {
      view.check?.();
      if (client.closed || this.inspectors.get(client) !== view || B.byId.get(id) !== sb || sb.ed.ver !== ver)
        throw noReceipt();
    };
    const layout = await this.renderPolicy(client, check, call =>
      this.pages.renderInspector('daemon', page.title(), depth, page.index, page.more, parts, page.line, check, call, explicit, exhausted));
    check();
    const text = layout?.text ?? 'Inspector layout unavailable.\n';
    const replace = B.replaceText(sb, text, SERVER_BY, { plain: true });
    ver = sb.ed.ver;
    await replace;
    check();
    sb.savedText = text; sb.savedHash = null;
    const receipt = { rid: id, stop: randomId(16) };
    view.display = { sb, ver, parts, warning: layout?.warning, run: layout?.warning === undefined ? undefined : page.explicit,
      rows: layout?.rows ?? new Map(), receipt };
    displayView(sb, client, layout?.point ?? 0, { ...receipt, kind: 'inspector' });
    return sb;
  }
  releaseInspection(source: Session): void {
    const view = source.owner && this.inspectors.get(source.owner);
    if (view?.source !== source) return;
    view.path = []; view.display = undefined; view.source = undefined;
    view.check = () => { throw noReceipt(); };
  }
  inspect(x: SchemeValue, client: Client | null, root?: Inspection, check?: () => void, source?: Session): Promise<SBuf> {
    if (!client || client.closed) this.fail('No client to display the inspector');
    check?.();
    const name = this.inspectors.get(client)?.name ?? `*Inspector ${this.nextInspectorId++}*`;
    const view: Inspector = { name, path: [root ?? this.describe(x)], check, source };
    this.inspectors.set(client, view);
    return this.showInspector(view, client);
  }
  async runInspector(client: Client, cmd: string, ctx: CallCtx, buf: string | undefined): Promise<CallResult> {
    if (!buf) throw noReceipt();
    this.checkViewAccess(client, buf);
    const view = this.inspectors.get(client), display = view?.display, origin = ctx.debugStop;
    if (!view || !display || buf !== display.sb.id || origin?.rid !== display.receipt.rid || origin.stop !== display.receipt.stop)
      throw noReceipt();
    const { sb, ver, parts, rows } = display;
    const check = () => {
      view.check?.();
      if (client.closed || ctx.editorFrame?.closed || this.inspectors.get(client) !== view || view.display !== display ||
          this.server.buffers.byId.get(buf) !== sb || sb.ed.ver !== ver) throw noReceipt();
    };
    check();
    const page = view.path.at(-1)!;
    const rope = sb.ed.rope, pos = typeof ctx.point === 'number' && Number.isSafeInteger(ctx.point) ? ctx.point - 1 : -1;
    const line = pos >= 0 && pos < rope.length ? rope.lineStart(rope.lineOf(pos)) : undefined;
    const checkChild = () => {
      if (view.path.length >= INSPECT_DEPTH) this.fail(`Inspector depth limit reached (${INSPECT_DEPTH} levels)`);
      if (!page.budget.left) this.fail(`Inspector traversal limit reached (${INSPECT_PARTS} parts)`);
    };
    if (cmd === 'inspector-run-explicit') {
      checkChild();
      const run = display.run;
      if (!run || display.warning === undefined || line !== display.warning)
        this.fail('Use x on the warning row for the warned user code');
      const dbg = this, { S, server: { threads: sched } } = this;
      return sched.spawn(function* () {
        check();
        if (display.run !== run) dbg.fail('The warned user code has already been run');
        display.run = undefined;
        let result: Inspection;
        try { result = run(); }
        catch (error) {
          check();
          yield new S.Block(dbg.showInspector(view, client, false), 'the display');
          throw error;
        }
        check();
        view.path.push(result);
        yield new S.Block(dbg.showInspector(view, client), 'the display');
        return { value: true };
      }, { kind: 'command', client, frame: ctx.editorFrame, rid: ctx.rid, name: cmd, buffer: sb.ed,
        by: sched.byFor(client), deadlineMs: sched.deadlineFor(client), debugOnError: false }).done;
    }
    if (cmd === 'inspector-enter') {
      checkChild();
      const row = line === undefined ? undefined : rows.get(line);
      if (row === undefined) this.fail('Point is not on an inspector part');
      view.path.push(this.describe(parts[row][1], page.budget));
    } else if (cmd === 'inspector-pop') {
      if (view.path.length > 1) view.path.pop();
    } else page.turn(cmd === 'inspector-next-page' ? 1 : -1);
    await this.showInspector(view, client);
    return { value: true };
  }
  inspectorObject(client: Client | null): SchemeValue {
    const view = client && this.inspectors.get(client);
    if (!view?.display) return false;
    view.check?.();
    return view.path.at(-1)!.object;
  }

  /* ---------- introspection ---------- */
  private threadLayout(total: number, start: number, rows: (string | number | boolean)[][]): SchemeValue {
    try { return threadLayout(this.L.get('threads-layout-source'), total, start, rows); }
    catch { throw new ProtoError('bad_request', 'Thread layout unavailable'); }
  }
  async showThreads(client: Client, start = 0, frame?: CallCtx['editorFrame'], first?: Thread, previous = false): Promise<SBuf> {
    if (client.closed || frame?.closed) throw noThreadReceipt();
    const { buffers: B, threads: { threads } } = this.server;
    const total = threads.size, records: ThreadRow[] = [], facts: (string | number | boolean)[][] = [];
    start = Math.min(start, Math.max(0, Math.ceil(total / THREAD_PAGE) - 1) * THREAD_PAGE);
    for (let t = first ?? threads.values().next().value; t && records.length < THREAD_PAGE; t = threads.get(previous ? t.older : t.newer)) {
      const thread = t, b = thread.client === client && thread.ts.data?.current, buffer = b && B.ofEd(b);
      records.push({ id: thread.id, buffer: buffer ? new WeakRef(buffer) : undefined, suspended: thread.state === 'suspended',
        stop: thread.client === client ? this.sessions.get(thread.id)?.view?.receipt : undefined });
      facts.push([thread.id, thread.state, thread.kind,
        thread.client ? `${thread.client.kind}:${thread.client.cid?.slice(0, 4) ?? ''}` : '-',
        Math.round(thread.runnableMs), thread.held.size, threadField(thread.name, 240),
        thread.waiting ? threadField(thread.waiting, 160) : false]);
    }
    if (previous) { records.reverse(); facts.reverse(); }
    const policy = this.threadLayout(total, start, facts.map(row => row.slice()));
    const [header, order] = Array.isArray(policy) ? policy : [];
    const safeText = (s: SchemeValue, limit: number): s is string =>
      typeof s === 'string' && s.length <= limit && threadField(s, limit) === s;
    if (policy?.length !== 2 || !Array.isArray(header) || header.length !== 3 ||
        !header.every(line => safeText(line, 240)) || !Array.isArray(order) || order.length !== records.length)
      this.fail('Invalid thread report layout');
    let text = `${header[0].trimStart()}\n${header[1].trimStart()}\n\n${header[2].trimStart()}\n`;
    const point = records.length ? text.length : 0, rows = new Map<number, ThreadRow>(), seen = new Set<number>();
    for (const decoration of order) {
      const n = Array.isArray(decoration) ? decoration[0] : undefined;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n >= records.length || seen.has(n) || decoration.length !== 6)
        this.fail('Invalid thread report row order');
      seen.add(n);
      const fact = facts[n], [id, , , , , , name, waiting] = fact;
      let columns = '';
      for (let col = 1; col <= 5; col++) {
        const field = decoration[col], want = col === 4 ? `${fact[col]} ms` : String(fact[col]);
        if (!safeText(field, 64) || field.trim() !== want) this.fail('Invalid thread report row decoration');
        columns += field + (col === 5 ? '' : ' ');
      }
      const identity = `${id}: ${name}${waiting ? ` (waiting for ${waiting})` : ''}`.replaceAll('│', '¦');
      rows.set(text.length, records[n]);
      text += `  ${pad(identity, 32)} │ ${columns}\n`;
    }
    let sb = this.threadReports.get(client)?.sb;
    if (!sb) {
      const name = `*Threads ${this.nextThreadReportId++}*`;
      this.viewOwners.set(viewId(name), client);
      sb = createView(this.server, name, 'threads-mode');
    }
    const report: ThreadReport = { sb };
    this.threadReports.set(client, report);
    const replace = B.replaceText(sb, text, SERVER_BY, { plain: true }), { ver } = sb, edVer = sb.ed.ver;
    await replace;
    if (client.closed || frame?.closed || this.threadReports.get(client) !== report ||
        B.byId.get(sb.id) !== sb || sb.ver !== ver || sb.ed.ver !== edVer) throw noThreadReceipt();
    sb.savedText = text; sb.savedHash = null;
    const receipt = { rid: sb.id, stop: randomId(16) };
    report.display = { receipt, ver, edVer, start, ids: records.map(r => r.id), rows };
    displayView(sb, client, point, { ...receipt, kind: 'threads' });
    return sb;
  }
  leaveThreads(client: Client, buf: unknown, stop?: string): void {
    const report = this.threadReports.get(client);
    if (report?.display && report.sb.id === buf && (stop === undefined || report.display.receipt.stop === stop))
      report.display = undefined;
  }
  async runThreadAction(client: Client, cmd: typeof threadActions[number], ctx: CallCtx, buf: string | undefined): Promise<CallResult> {
    if (!buf) throw noThreadReceipt();
    this.checkViewAccess(client, buf);
    const report = this.threadReports.get(client), shown = report?.display;
    if (!report || !shown) throw noThreadReceipt();
    const { sb } = report, { receipt } = shown, { debugStop, editorFrame } = ctx;
    if (client.closed || editorFrame?.closed || sb.id !== buf || debugStop?.rid !== receipt.rid || debugStop.stop !== receipt.stop ||
        ctx.ver !== shown.ver || this.server.buffers.byId.get(buf) !== sb || sb.ver !== shown.ver || sb.ed.ver !== shown.edVer)
      throw noThreadReceipt();
    if (cmd === 'threads-next-page' || cmd === 'threads-previous-page') {
      const next = cmd === 'threads-next-page';
      const live = this.server.threads.threads, ids = next ? shown.ids.toReversed() : shown.ids;
      const anchor = ids.find(id => live.has(id));
      if (anchor === undefined) this.fail('Thread page expired; refresh with list-threads');
      const edge = live.get(live.get(anchor)![next ? 'newer' : 'older']);
      if (!edge) return { value: false, msg: 'No more threads in that direction' };
      await this.showThreads(client, Math.max(0, shown.start + (next ? THREAD_PAGE : -THREAD_PAGE)), editorFrame, edge, !next);
      return { value: true };
    }
    const rope = sb.ed.rope, pos = typeof ctx.point === 'number' && Number.isSafeInteger(ctx.point) ? ctx.point - 1 : -1;
    const row = pos >= 0 && pos < rope.length ? shown.rows.get(rope.lineStart(rope.lineOf(pos))) : undefined;
    if (!row) this.fail('Point is not on a thread row');
    const { suspended, stop } = row, thread = this.server.threads.threads.get(row.id);
    if (!thread?.alive) throw noThreadReceipt();
    if (thread.client !== client) this.fail('This thread is not owned by the calling client');
    const s = this.sessions.get(row.id), view = s?.view;
    if ((cmd === 'threads-debug' || suspended || thread.state === 'suspended') &&
        (!stop || !s || !view || !this.matchesView(client, s, view, stop))) throw noThreadReceipt();
    if (cmd === 'threads-visit') {
      const buffer = row.buffer?.deref();
      if (!buffer || thread.ts.data?.current !== buffer.ed || this.server.buffers.ofEd(buffer.ed) !== buffer)
        this.fail('This thread has no current shared buffer to visit');
      this.checkViewAccess(client, buffer.id);
      report.display = undefined;
      displayView(buffer, client);
      return { value: true };
    }
    if (cmd === 'threads-debug') {
      report.display = undefined;
      this.displaySession(s!, view!.sb, view!.rows.keys().next().value ?? 0, view!.start, view!.rows);
      return { value: true };
    }
    return { value: thread.interrupt(thread.evaluation ? new this.S.Interrupt() : new this.S.SchemeError('quit', 'Quit', [])) };
  }
  clientsText(): string {
    const cs = [...this.server.clients];
    const out = [`${cs.length} client${cs.length === 1 ? '' : 's'}`, '', `  ${pad('cid', 10)}${pad('kind', 7)}${pad('device', 24)}${pad('buffers', 9)}session`];
    for (const c of cs) out.push(`  ${pad(c.cid ? c.cid.slice(0, 8) : '-', 10)}${pad(c.kind || '-', 7)}${pad(clip(c.device || '-', 22), 24)}${pad(c.buffers.size, 9)}${c.session || ''}`);
    return out.join('\n') + '\n';
  }
  clientInfo(c: Client): ClientInfo { return { cid: c.cid, kind: c.kind, device: c.device, session: c.session, buffers: [...c.buffers].map(sb => sb.id) }; }
  apropos(pattern: string): AproposItem[] {
    return this.aproposMatches(pattern).items;
  }
  aproposMatches(pattern: string, limit = Infinity): { count: number; items: AproposItem[] } {
    const { S } = this;
    let re: RegExp; try { re = new RegExp(pattern, 'i'); } catch (e) { re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); }
    type Hit = { name: string; macro: boolean; value: SchemeValue };
    const cmp = (a: Hit, b: Hit) => a.name < b.name ? -1 : a.name > b.name ? 1 : Number(a.macro) - Number(b.macro);
    const hits: Hit[] = [];
    let count = 0;
    // Only the report is capped. Once full, keep a max-heap of the first LIMIT
    // names in display order. Fetch no documentation until selection is complete.
    const offer = (name: string, macro: boolean, value?: SchemeValue) => {
      count++;
      if (hits.length < limit) { hits.push({ name, macro, value }); return; }
      if (count === limit + 1) hits.sort((a, b) => cmp(b, a)); // descending is already a max-heap
      if (name > hits[0].name || (name === hits[0].name && (macro || !hits[0].macro))) return;
      const hit = { name, macro, value };
      let i = 0;
      for (let child = 1; child < limit; child = 2 * i + 1) {
        if (child + 1 < limit && cmp(hits[child], hits[child + 1]) < 0) child++;
        if (cmp(hits[child], hit) <= 0) break;
        hits[i] = hits[child]; i = child;
      }
      hits[i] = hit;
    };
    for (const [nm, box] of S.globals) {
      if (!re.test(nm)) continue;
      const slot = S.aproposBindingSlot(box);
      if (slot && (!('value' in slot) || slot.value !== undefined)) offer(nm, false, slot.value);
    }
    for (const nm of S.macros.keys()) if (re.test(nm)) offer(nm, true);
    const field = (s: string) => limit === Infinity ? s : s.slice(0, 256);
    const first = (s: unknown) => typeof s === 'string' ? field(s).split('\n', 1)[0] : '';
    const items = hits.sort(cmp).map(({ name, macro, value: v }): AproposItem => {
      if (!macro && typeof v === 'function') {
        const prop = (k: string): unknown => types.isProxy(v) ? undefined : Object.getOwnPropertyDescriptor(v, k)?.value;
        const where = prop('where');
        return { name: field(name), kind: prop('interactive') === undefined ? 'function' : 'command',
          where: typeof where === 'string' && field(where) || 'both', doc: first(prop('doc')) };
      }
      return { name: field(name), kind: macro ? 'macro' : 'variable', where: 'both', doc: first(S.gdoc.get(name)) };
    });
    return { count, items };
  }
  /* Where NAME is defined: {file, line, kind} for a Scheme procedure (its lambda's location), a JS primitive
     (the registry's line in src or server) or a macro; null when unknown. */
  findDefinition(nm: string): DefinitionLocation | null {
    const { S, L } = this;
    const f = L.fnOrNull(S.intern(nm));
    if (f && typeof f.params !== 'string') {
      const l = f.loc;
      return l && l.line !== undefined ? { file: l.file || null, line: l.line, col: l.col, kind: 'procedure' } : null;
    }
    const p = this.registry().find(r => r.name === nm);
    if (p && p.source) { const [file, line] = p.source.split(':'); return { file, line: line === undefined ? null : Number(line), kind: 'primitive' }; }
    const macro = S.macros.get(nm);
    if (macro) return { file: macro.loc?.file ?? null, line: macro.loc?.line ?? null, col: macro.loc?.col, kind: 'macro' };
    return null;
  }
  documentation(nm: string): { args?: string; doc?: string; file?: string | null; line?: number | null; col?: number } | null {
    const { L, S } = this, sym = S.intern(nm);
    const f = L.fnOrNull(sym), macro = S.macros.get(nm);
    if (!f && !macro && L.get(nm) === undefined) return null;
    const doc = f?.doc ?? S.gdoc.get(nm);
    const params = f?.params ?? macro?.params;
    const args = params === undefined ? undefined : typeof params === 'string' ? params : S.writePreview(params);
    const loc = this.findDefinition(nm);
    return { args, doc, file: loc?.file, line: loc?.line, col: loc?.col };
  }
  room(): RoomInfo {
    const m = process.memoryUsage();
    const bufs = this.server.buffers.all();
    let journalBytes = 0;
    try { const d = path.join(this.server.cfg.stateDir, 'buffers'); for (const f of fs.readdirSync(d)) { try { journalBytes += fs.statSync(path.join(d, f)).size; } catch (e) { /* gone */ } } } catch (e) { /* no journals yet */ }
    return { heapUsedMiB: Math.round(m.heapUsed / 1048576 * 10) / 10, heapTotalMiB: Math.round(m.heapTotal / 1048576 * 10) / 10, rssMiB: Math.round(m.rss / 1048576 * 10) / 10, externalMiB: Math.round(m.external / 1048576 * 10) / 10,
      buffers: bufs.length, chars: bufs.reduce((n, sb) => n + sb.ed.rope.length, 0), journalBytes, threads: this.server.threads ? this.server.threads.threads.size : 0, clients: this.server.clients.size, imageEntries: this.server.image.entries.length };
  }

  /* ---------- the primitive registry (R4.48) ---------- */
  /* Source lines of the definers: D('name', CMD('name', pred('name', blocking('name', G('name' in src
     and server. The scan is textual and runs once. */
  sourceMap(): Map<string, string> {
    if (this._sources) return this._sources;
    const map = new Map<string, string>(), files = new Map<string, string>();
    const scan = (dir: string, rel: string) => {
      let names: string[] = []; try { names = fs.readdirSync(dir); } catch (e) { return; }
      for (const f of names) {
        if (!/\.(js|mjs|mts|cts|ts)$/.test(f) || f.endsWith('.d.ts') || (f.endsWith('.js') && names.includes(f.slice(0, -3) + '.ts'))) continue; // a built .js beside its .ts: the .ts
        const lines = fs.readFileSync(path.join(dir, f), 'utf8').split('\n');
        lines.forEach((line, i) => {
          const re = /\b(?:D|CMD|pred|blocking|G|def|serverOnly\(L\.D|L\.D|L\.CMD)\(\s*'([^']+)'/g;
          let m: RegExpExecArray | null; while ((m = re.exec(line))) if (!map.has(m[1])) map.set(m[1], `${rel}/${f}:${i + 1}`);
        });
        /* Primitives defined in loops (caar, <, ...) have no definer line: the file where the name is quoted. */
        const quoted = /'([^'\s]+)'/g; let q: RegExpExecArray | null; const text = lines.join('\n');
        while ((q = quoted.exec(text))) if (!files.has(q[1])) files.set(q[1], `${rel}/${f}`);
      }
    };
    scan(path.join(EDWIN, 'src'), 'edwin/src'); scan(path.join(EDWIN, 'server'), 'edwin/server');
    for (const [nm, file] of files) if (!map.has(nm)) map.set(nm, file);
    this._sources = map; return map;
  }
  /* The definer's file:line from the stack def captured (scheme.ts def), relative to the repository: the first
     frame that is not one of the definer helpers (D, CMD, pred, G, blocking, ...). */
  defSource(f: SchemeValue): string | null {
    if (!f.defAt) return null;
    const HELPERS = new Set(['def', 'D', 'CMD', 'pred', 'G', 'blocking', 'serverOnly', 'defineConditionType', 'alias']);
    for (const raw of String(f.defAt).split('\n').slice(1)) {
      const m = /^\s*at\s+(?:([^\s(]+)\s+\()?(?:file:\/\/)?([^():\s]+\.(?:m?js|[mc]?ts)):(\d+)(?::\d+)?\)?\s*$/.exec(raw);
      if (!m) continue;
      const [, fn, file, line] = m;
      if (fn && HELPERS.has(fn.replace(/^.*\./, ''))) continue;
      const i = file.indexOf('/edwin/');
      if (i < 0) continue;
      return `${file.slice(i + 1)}:${line}`;
    }
    return null;
  }
  /* Every JS primitive of the image: name, arity (the parameter string), documentation, where it runs, source. */
  registry(): PrimitiveEntry[] {
    const { S } = this, src = this.sourceMap(), out: PrimitiveEntry[] = [];
    for (const [nm, box] of S.globals) {
      const f = box.value;
      if (typeof f !== 'function' || f.scope || !(typeof f.params === 'string' || f.defAt)) continue; // compound procedures are Scheme
      const source = this.defSource(f) || src.get(nm) || src.get(f.procName) || null;
      out.push({ name: nm, args: typeof f.params === 'string' ? f.params : '', doc: f.doc ? String(f.doc).split('\n')[0] : '', where: f.where || (source && source.startsWith('edwin/server/') ? 'server' : 'both'), command: f.interactive !== undefined, blocking: typeof f.gen === 'function', source });
    }
    out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return out;
  }
  /* Frame stubs need only explicitly server-only JS primitives, not source locations. */
  private *serverPrimitives(): IterableIterator<[string, SchemeValue]> {
    for (const [name, box] of this.S.globals) {
      const f = box.value;
      if (name !== '%image-server?' && typeof f === 'function' && !f.scope && f.where === 'server' &&
          (typeof f.params === 'string' || f.defAt)) yield [name, f];
    }
  }
  primitiveStubs(): [string, string][] {
    return Array.from(this.serverPrimitives(), ([name, f]): [string, string] => [name, typeof f.params === 'string' ? f.params : ''])
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  }
  primitiveDocs(): [string, string][] {
    return Array.from(this.serverPrimitives(), ([name, f]) => [name, f.doc ? String(f.doc).split('\n')[0] : '']);
  }
}

/* ---------- the module ---------- */
export async function install(server: Server): Promise<void> {
  const { L, Ed } = server, S = L.S;
  const dbg = new Debugger(server);
  server.debugger = dbg;
  server.onMessage('threads-leave', (client, msg) => {
    if (typeof msg.stop === 'string') dbg.leaveThreads(client, msg.buf, msg.stop);
  });
  const sched = server.threads;
  if (!sched) throw new Error('debug.mts needs threads.mts installed first');
  L.defvar('debug-on-error', true, 'Non-nil means a condition no handler takes suspends its thread in the debugger (R4.35). Commands run for frames only; cli calls and background threads report instead.');
  L.defvar('threads-layout-source', false, 'Thread report layout as Scheme procedure source, or #f for the shipped layout. Evaluated without editor or thread primitives.');

  /* The evaluator asks here when a condition reaches the top without a handler (scheme.ts debugG). */
  S.hooks.debugG = function* (cond: SchemeValue, continuable: boolean): SchemeGen {
    const t = sched.current;
    /* A deadline (R14.13) or a cancelled thread ends the thread; it is not a bug to debug. */
    const kind = S.liveConditionKind(cond);
    if (kind === 'timeout' || kind === 'thread-cancelled') return undefined;
    if (!dbg.wants(t)) return undefined;
    const v = yield new S.Suspend(cond, continuable); // the scheduler parks the thread; the debugger resumes it
    return { value: v };
  };
  sched.onSuspend = (t: Thread, y: Suspension | StepPause) => dbg.onSuspend(t, y).catch((e: Error) => {
    server.log.error('debugger', { error: e.stack || String(e) });
    const s = dbg.sessions.get(t.id);
    const failure = y instanceof S.Suspend ? (y as Suspension).condition : e;
    if (t.state === 'suspended' && t.suspend === y) {
      if (s) dbg.leave(s, { throw: failure }); else sched.resumeThread(t, { throw: failure });
    }
  });
  /* The owning evaluation can still be interrupted independently of its debugger view. */
  sched.onUnsuspend = (t: Thread) => dbg.drop(t);
  server.onDisconnect(client => dbg.disconnect(client));
  const D = (nm: string, args: string, doc: string, fn: (args: SchemeValue[]) => SchemeValue, gen?: (args: SchemeValue[]) => SchemeGen) => { const f = L.D(nm, args, doc, fn); f.where = 'server'; if (gen) f.gen = gen; return f; };
  const cur = () => sched.current;
  const caller = () => cur()?.client ?? null;
  const frameClient = () => dbg.frameFor(cur() ?? { client: null });
  const blockOn = (p: Promise<unknown>) => new S.Block(p, 'the display');
  const namedActionOnly = (): never => dbg.fail('Use a named debugger action with the current debugger stop receipt');
  const num = (x: SchemeValue, who: string): number => { const n = S.num(x, who); if (!Number.isInteger(n) || n < 0) throw new S.SchemeError('range-error', `${who}: expected a non-negative integer`, [x]); return n; };

  // Raw Scheme buffer operations must not bypass the same view ownership checks as the wire.
  const visibleBuffer = (name: string) => {
    const t = cur(), id = viewId(name);
    if (t?.name === LAYOUT_THREAD && privateView.test(id)) return false;
    if (t?.client) return dbg.canAccessView(t.client, id);
    return !t || !privateView.test(id);
  };
  const { getBuffer, getBufferCreate, toBuffer } = Ed;
  Ed.getBuffer = (name: string) => visibleBuffer(name) ? getBuffer(name) : null;
  Ed.getBufferCreate = (name: string) => {
    if (!visibleBuffer(name)) dbg.fail(`No such buffer ${name}`);
    return getBufferCreate(name);
  };
  Ed.toBuffer = (value: SchemeValue) => {
    const b = toBuffer(value);
    if (!visibleBuffer(b.name)) dbg.fail(`No such buffer ${b.name}`);
    return b;
  };
  L.D('buffer-list', '', 'List the live buffers visible to the caller.', () => S.listOf(Ed.E.buffers.filter((b: { name: string }) => visibleBuffer(b.name))));

  D('debugger-sessions', '', 'The ids of the threads suspended in the debugger for the caller.', () => S.listOf(dbg.visible(caller()).map(s => s.thread.id)));
  // The host dispatches backtrace commands without invoking their mutable Scheme bodies.
  D('debugger-locals', 'frame [thread]', 'Show stack frame locals via the named debugger action.', namedActionOnly);
  D('debugger-invoke-restart', 'index [thread . args]', 'Invoke a restart via the named debugger action.', namedActionOnly);
  D('debugger-continue', '[value thread]', 'Continue a pause via the named debugger action.', namedActionOnly);
  D('debugger-step-mode', 'mode', 'Step via the named debugger action.', namedActionOnly);
  D('debugger-abort', '[thread]', 'Abort a pause or dismiss a backtrace via the named debugger action.', namedActionOnly);
  D('%debugger-refresh', '', 'Refresh a backtrace via the named debugger action.', namedActionOnly);
  D('debugger-eval', 'frame form [thread]', 'Evaluate a form in a stack frame via the named debugger action.', namedActionOnly);
  D('inspect', 'object', 'Open the inspector on OBJECT (R4.50).', () => { throw new S.SchemeError('cannot-block', 'inspect: cannot wait here', []); }, function* ([x]) {
    if (cur()?.name === LAYOUT_THREAD) dbg.fail('Debugger layout cannot replace the inspector');
    yield blockOn(dbg.inspect(x, caller())); return S.UNSPEC;
  });
  for (const [nm, args] of [['%inspect-nth', 'n'], ['%inspect-pop', ''], ['%inspect-next', ''], ['%inspect-prev', '']])
    D(nm, args, 'Use the named action on the displayed inspector.', namedActionOnly);
  D('inspector-object', '', 'The object the inspector shows, or #f.', () => cur()?.name === LAYOUT_THREAD ? false : dbg.inspectorObject(caller()));
  D('%show-special', 'name text', 'Render TEXT in the server special buffer NAME and display it in the calling frame.', () => { throw new S.SchemeError('cannot-block', '%show-special: cannot wait here', []); },
    function* ([nm, text]) {
      const name = S.str(nm, '%show-special');
      if (privateView.test(viewId(name))) dbg.fail('Reserved debugger view name');
      const sb = yield blockOn(showSpecial(server, name, S.str(text, '%show-special'), frameClient()));
      return sb.id;
    });
  D('%show-threads', '', 'Display the calling client’s thread report.', () => { throw new S.SchemeError('cannot-block', '%show-threads: cannot wait here', []); },
    function* () {
      const client = caller();
      if (!client || cur()?.name === LAYOUT_THREAD) return dbg.fail('No client to display the thread report');
      const sb = yield blockOn(dbg.showThreads(client, 0, cur()?.frame));
      return sb.id;
    });
  D('%clients-text', '', 'The *Clients* listing.', () => dbg.clientsText());
  D('list-clients-internal', '', 'The connected clients.', () => S.listOf([...server.clients]));
  const aproposPattern = (p: SchemeValue): string => {
    if (typeof p !== 'string') throw new S.SchemeError('wrong-type-argument', 'apropos: expected a string');
    return p;
  };
  D('apropos-internal', 'pattern', 'Names matching PATTERN (a regexp) as (name kind where doc).', ([p]) => S.listOf(dbg.apropos(aproposPattern(p)).map(it => S.listOf([S.intern(it.name), S.intern(it.kind), S.intern(it.where), it.doc]))));
  D('%apropos-text', 'pattern', 'The *Apropos* listing for PATTERN.', ([p]) => {
    const pat = aproposPattern(p), { count, items } = dbg.aproposMatches(pat, dbg.pages.aproposLimit);
    function* rows() { for (const { name, kind, where, doc } of items) yield [name, kind, where, doc]; }
    return dbg.pages.aproposText(pat, rows(), count);
  });
  D('find-definition-location', 'name', 'Where NAME is defined: (file line kind column), or #f.', ([n]) => { const r = dbg.findDefinition(n instanceof S.Sym ? n.name : S.str(n, 'find-definition')); return r ? S.listOf([r.file || false, r.line === null ? false : r.line, S.intern(r.kind), r.col ?? 0]) : false; });
  D('%visit-definition', 'file line col', 'Visit a definition in the calling frame.', ([f, ln, col]) => {
    const c = frameClient(), file = S.str(f, '%visit-definition');
    const line = num(ln, '%visit-definition');
    if (c && line) c.send({ t: 'scheme-definition', loc: { file, line, col: num(col, '%visit-definition') } });
    return S.UNSPEC;
  });
  D('room-internal', '', 'Heap, buffers and journal sizes as an alist (R4.50).', () => jsonToScheme(S, dbg.room()));
  D('primitive-registry', '', 'Every JS primitive: (name args doc where command? blocking? source) (R4.48).', () => S.listOf(dbg.registry().map(p => S.listOf([S.intern(p.name), p.args, p.doc, S.intern(p.where), p.command, p.blocking, p.source || false]))));
  D('primitive-where', 'name', 'Where the primitive NAME runs: server, frame or both; #f for a compound procedure.', ([n]) => { const f = L.fnOrNull(n); if (!f || f.scope) return false; return S.intern(f.where || 'both'); });

  /* Server commands reached by call{cmd} (wb, and frames in E3); a Scheme condition becomes bad_request. */
  const num0 = <D extends number | undefined>(a: unknown[], i: number, dflt: D): number | D => (Array.isArray(a) && a[i] !== undefined && a[i] !== null ? Number(a[i]) : dflt);
  const define = server.defineCommand.bind(server);
  server.defineCommand = (nm, fn) => define(nm, async (...a) => {
    try { return await fn(...a); }
    catch (e) { if (S.liveConditionKind(e) !== undefined || S.Interrupt.has(e)) throw new ProtoError('bad_request', S.liveErrorMessage(e)); throw e; }
  });
  for (const [cmd, action] of interactiveActions)
    server.defineCommand(cmd, (client, args, ctx, buf) => dbg.runInteractive(client, cmd, action, args, ctx, buf));
  for (const cmd of ['inspector-enter', 'inspector-pop', 'inspector-next-page', 'inspector-previous-page', 'inspector-run-explicit'])
    server.defineCommand(cmd, (client, _args, ctx, buf) => dbg.runInspector(client, cmd, ctx, buf));
  server.defineCommand('list-threads', async (client, _args, ctx) => {
    if (ctx.debugStop) throw noThreadReceipt();
    return { value: (await dbg.showThreads(client, 0, ctx.editorFrame)).id };
  });
  for (const cmd of threadActions) server.defineCommand(cmd, (client, _args, ctx, buf) => dbg.runThreadAction(client, cmd, ctx, buf));
  server.defineCommand('debugger-state', client => {
    const sessions = dbg.visible(client);
    return { value: { current: sessions.at(-1)?.thread.id ?? null, sessions: sessions.map(s => ({
      thread: s.thread.id, condition: s.conditionName(), report: s.report(), continuable: s.continuable, frames: s.frames.length,
      restarts: s.restarts.map(r => ({ name: r.name ? r.name.name : null, report: S.restartReport(r) })),
    })) } };
  });
  server.defineCommand('debugger-frames', (client, args, ctx, buf) => {
    const { s, view: { start, count } } = dbg.target(client, num0(args, 0, undefined), buf, ctx);
    return { value: s.frames.slice(start, start + count).map((f, row) => {
      const entries: [string, string | null][] = [], locals = s.locals(start + row, true);
      let local = locals.next();
      for (; !local.done && entries.length < FRAME_PAGE; local = locals.next()) {
        const [k, v] = local.value;
        entries.push([k, v === undefined ? null : S.debugText(v, 240)]);
      }
      return { index: start + row, name: S.debugProcName(f.proc), locals: Object.fromEntries(entries),
        ...(!local.done || local.value ? { localsTruncated: true } : {}),
        loc: f.loc ? `${f.loc.file || ''}:${f.loc.line}` : null };
    }) };
  });
  server.defineCommand('debugger-eval', async (client, args, ctx, buf) => {
    const bound = dbg.target(client, num0(args, 2, undefined), buf, ctx);
    if (typeof args[1] !== 'string') throw new ProtoError('bad_request', 'debugger-eval needs [frame, form]');
    try { return { value: S.writePreview(await dbg.evalIn(bound.s, num0(args, 0, 0), args[1], client, ctx, bound)) }; }
    catch (e) {
      if (!Aborted.has(e)) throw e;
      return sched.errorResult(e, null, null, '', client);
    }
  });
  server.defineCommand('debugger-restart', (client, args, ctx, buf) => {
    if (!args.length && client.kind !== 'cli') return dbg.runInteractive(client, 'debugger-restart', 'restart', args, ctx, buf);
    const { s } = dbg.target(client, num0(args, 1, undefined), buf, ctx);
    return { value: dbg.restart(s, num0(args, 0, 0), (Array.isArray(args[2]) ? args[2] : []).map(a => jsonToScheme(S, a))) };
  });
  server.defineCommand('debugger-continue', (client, args, ctx, buf) => ({ value: dbg.continue_(dbg.target(client, num0(args, 1, undefined), buf, ctx).s, args[0] === undefined ? S.UNSPEC : jsonToScheme(S, args[0])) }));
  server.defineCommand('debugger-abort', (client, args, ctx, buf) => ({ value: dbg.abort(dbg.target(client, num0(args, 0, undefined), buf, ctx).s) }));
  server.defineCommand('debugger-show', async (client, args, ctx, buf) => {
    const bound = dbg.target(client, num0(args, 0, undefined), buf, ctx);
    return { value: { buf: (await dbg.showSession(bound.s, bound.view.start, bound)).id } };
  });
  server.defineCommand('inspect', async (client, [form], ctx) => {
    if (typeof form !== 'string') throw new ProtoError('bad_request', 'inspect needs a form');
    const v = await dbg.evalIn(null, 0, form, client, ctx), root = dbg.describe(v);
    return { value: { buf: (await dbg.inspect(v, client, root)).id, title: root.title() } };
  });
  server.defineCommand('scheme-inspect-value', async (client, [rid]) => ({ value: { buf: (await dbg.inspectValue(client, rid)).id } }));
  server.defineCommand('scheme-release-value', (client, [rid]) => ({ value: dbg.releaseValue(client, rid) }));
  server.defineCommand('scheme-debug-error', async (client, [rid]) => ({ value: { buf: (await dbg.showError(client, rid)).id } }));
  server.defineCommand('scheme-abort-stop', (client, args) => ({ value: dbg.abortStop(client, args) }));
  server.defineCommand('scheme-documentation', (client, [name]) => {
    if (typeof name !== 'string') throw new ProtoError('bad_request', 'scheme-documentation needs a name');
    return { value: dbg.documentation(name) };
  });
  server.defineCommand('client-list', () => ({ value: [...server.clients].map(c => dbg.clientInfo(c)) }));
  server.defineCommand('apropos-list', (client, args) => { const p = typeof args[0] === 'string' ? args[0] : ''; return { value: dbg.apropos(p) }; });
  server.defineCommand('definition-of', (client, args) => { if (typeof args[0] !== 'string') throw new ProtoError('bad_request', 'find-definition needs a name'); const r = dbg.findDefinition(args[0]); return r ? { value: r, msg: r.file ? `${args[0]} is defined at ${r.file}:${r.line}` : `${args[0]} is a ${r.kind} without a recorded location` } : { value: null, msg: `No definition found for ${args[0]}` }; });
  server.defineCommand('room-info', () => { const r = dbg.room(); return { value: r, msg: `Heap ${r.heapUsedMiB} of ${r.heapTotalMiB} MiB, RSS ${r.rssMiB} MiB; ${r.buffers} buffers, ${r.chars} chars; journals ${Math.round(r.journalBytes / 1024)} KiB; ${r.threads} threads, ${r.clients} clients` }; });
  server.defineCommand('primitives', () => ({ value: dbg.registry() }));
  server.defineCommand('primitive-docs', () => ({ value: dbg.primitiveDocs() }));
  server.defineCommand = define;
  server.statusProviders.push(() => ({ debugger: dbg.sessions.size }));

  S.evalString(fs.readFileSync(SCM_FILE, 'utf8'), 'edwin:scm/debug.scm');
}
