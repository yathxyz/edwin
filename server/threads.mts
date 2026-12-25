// The scheduler of the server image (spec §4.8: R4.38–R4.42, R4.46; §4.6: R4.27–R4.29; R14.13).
//
// Every evaluation in edwind runs as a thread: a generator (scheme.ts in generator mode) driven here.
// Command threads (call{form}, call{cmd}, agent tools) run until they finish, block or pass their
// deadline; every COMMAND_BREAK_MS they let the event loop run (I/O, interrupt and answer messages,
// edits to buffers they do not hold) and continue before any other thread. Background threads
// (make-thread, timers, process filters, model streams) run in SLICE_MS slices, round robin. A thread
// yields Block (a promise: sleep, ask, join, I/O), PREEMPT (its slice is over) or Suspend (the debugger
// holds it); the thread's state (shadow stack, handlers, restarts, parameter bindings, current buffer,
// echo area) is swapped by Scheme.switchTo and hooks.threadSwitch.
//
// Held buffers (R4.41): a thread holds every shared buffer it edits or makes current, from then until
// its next blocking point or its end. Client edits to a held buffer wait in the sequencer; the thread's
// own edits (origin local) are captured at edit time and sequenced as one batch at release, attributed to the
// thread's by (the frame's cid for a command run for a frame, R4.28). A thread that holds a buffer for
// more than HOLD_MS of runnable time gets the timeout condition. A server-made batch (applyBatch) or a
// second thread editing a held buffer first flushes the holder's pending edits as a batch, so the
// history stays in rope order; such a holder may then see its positions move (recorded choice).
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIENT_QUEUE_CAP, isObj, ProtoError } from './proto.mts';
import { DEADLINE_FRAME_MS, DEADLINE_CLI_MS } from './session.mts';
import { Aborted, jsonToScheme } from './scheme-values.mts';
export { Aborted, jsonToScheme } from './scheme-values.mts';
import type { AskMsg, By, CallCtx, CallResult, Condition, Op, SchemeEvaluation, WireMessage } from './proto.mts';
import type { Client, EditorFrame } from './session.mts';
import type { SBuf } from './buffers.mts';
import type { Ed as Edwin, EdBuffer, Lisp, Log, SchemeValue, Server } from './main.mts';

/* The evaluator S of src (scheme.ts), outside this program's types like the rest of L. */
type Scheme = Lisp['S'];
/* A generator the scheduler drives: it yields S.Block, S.Suspend or S.PREEMPT and is resumed with a value. */
export type SchemeGen = Generator<SchemeValue, SchemeValue, SchemeValue>;
export type ThreadBody = (t: Thread) => SchemeGen;
export type ThreadKind = 'command' | 'background';
export type ThreadStateName = 'new' | 'runnable' | 'running' | 'blocked' | 'suspended' | 'done';
/* What the scheduler keeps per thread beside the evaluator's state: the current buffer, the echo area, inhibit-read-only. */
export interface ThreadData { current: EdBuffer | null; echo: string; inhibitRO: boolean }
/* A restart of scheme.ts (S.Restart). */
export interface Restart { name: SchemeSymbol | false; report: SchemeValue; interactive: SchemeValue; fn: SchemeValue; tag: object; js: boolean }
export interface SchemeSymbol { name: string }
/* scheme.ts ThreadState: the fields the scheduler and the debugger touch. */
export interface ThreadState {
  name: string | null;
  data: ThreadData | null;
  sliceEnd: number;
  deadlineAt: number;
  canSuspend: boolean;
  stepper?: SchemeValue;
  liveEvaluation?: boolean;
  unwinding: boolean;
  restarts: { r: Restart; next: ThreadState['restarts'] } | null;
}
/* How a thread goes on at its next step: a value for its yield, or something thrown there. */
export interface Resume { value?: SchemeValue; throw?: SchemeValue }
export interface ThreadOptions {
  name?: string;
  kind?: ThreadKind;
  client?: Client | null;
  frame?: EditorFrame | null;
  rid?: string | null;
  by?: By;
  buffer?: EdBuffer | null;
  deadlineMs?: number | null;
  debugOnError?: boolean;
  evaluation?: boolean;
}
export interface PendingAsk { resolve: (v: unknown) => void; reject: (e: unknown) => void; kind: string; receipt?: string }
/* A wait queue entry of a mutex or mailbox (install's awaitTurn). */
export interface Waiter { wake: ((v: true) => void) | null }
export interface MutexLike { name: string | null; owner: Thread | null; waiters: Waiter[] }
/* A buffer held by a thread (R4.41): capture independently of the bounded redisplay log. */
export interface Hold { thread: Thread; ops: Op[] }
export interface ThreadInfo { id: number; name: string; kind: ThreadKind; state: ThreadStateName; waiting: string | null; client: string | null; rid: string | null; runnableMs: number; remainingMs: number | null; held: string[]; startedAt: number }
export interface Timer { id: symbol; fn: SchemeValue; args: SchemeValue[]; repeat: number | boolean | null | undefined; idle: boolean; handle: NodeJS.Timeout | null; fired: boolean; label: string; secs?: number; __print(): string }
export interface TimerObject { __print(): string; id: symbol; timer: Timer }
export interface TimerOptions { at: number; repeat: number | boolean | null; idle?: boolean; label?: string }
export interface EvalOptions { buf?: string; ctx?: CallCtx; deadlineMs?: number | null; name?: string; evaluation?: SchemeEvaluation }
export type SchedulerStatus = { loopLagP95Ms: number | null; ackP95Ms: number | null; threads: number; threadsSuspended: number };

export const name = 'threads';
export const SLICE_MS = 5;
export const COMMAND_BREAK_MS = 20;
export const HOLD_MS = 250;
export const CMD_TIMEOUT_DEFAULT_MS = 60000;
export const ASK_KINDS = ['string', 'completing', 'y-or-n', 'yes-or-no', 'number', 'char', 'lifecycle-review'];
// Budget both the text (up to six escaped JSON bytes per UTF-16 code unit)
// and a frame envelope (including the escaped 64-byte rid) per write.
const LIVE_OUTPUT_BYTES = CLIENT_QUEUE_CAP / 2;
const LIVE_OUTPUT_ENVELOPE = 480;
const LIVE_OUTPUT_CHUNK = 16 * 1024;
const LIVE_OUTPUT_TRUNCATED = '\n[Scheme output truncated]\n';
const clip = (s: string, limit: number) => s.length > limit ? s.slice(0, limit - 1) + '…' : s;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCM_FILE = path.join(HERE, '..', 'scm', 'threads.scm');
/* setTimeout fires at once past 2^31 - 1 ms (24.8 days): a longer wait goes in parts. KEEP takes each part's handle. */
function after(ms: number, fn: () => void, keep?: (h: NodeJS.Timeout) => void): void {
  const part = Math.min(ms, 2 ** 31 - 1);
  const h = setTimeout(() => { if (ms > part) after(ms - part, fn, keep); else fn(); }, part);
  h.unref(); keep?.(h);
}
const ABORTED = { toString() { return '#<aborted>'; } };

let nextId = 1;

export class Thread {
  declare sched: Scheduler;
  declare id: number;
  older = 0; newer = 0; // Live neighbours in thread-id order; page without rescanning a prefix.
  declare name: string;
  declare kind: ThreadKind;
  declare client: Client | null;
  readonly frame: EditorFrame | null;
  private editorInput: string | null = null;
  declare rid: string | null;
  declare by: By;
  declare ts: ThreadState;
  declare state: ThreadStateName;
  declare waiting: string | null;
  declare gen: SchemeGen | null;
  declare resume: Resume | null;
  declare waitToken: number;
  declare remainingMs: number;
  declare runnableMs: number;
  declare startedAt: number;
  declare held: Set<SBuf>;
  declare holdSince: number;
  declare owned: Set<MutexLike>;
  declare suspend: SchemeValue | null; // the S.Suspend yielded: {condition, continuable}
  declare result: SchemeValue;
  declare error: unknown;
  declare debugOnError: boolean;
  declare evaluation: boolean;
  declare done: Promise<SchemeValue>;
  declare resolveDone: (v: SchemeValue) => void;
  declare rejectDone: (e: unknown) => void;
  declare ask: PendingAsk | null;
  /* Set by Scheduler.spawn. */
  declare abortTag: object;
  declare abortRestart: Restart;
  /* Set while the thread runs or waits: */
  declare pendingThrow: SchemeValue | null | undefined;
  declare flushes: Promise<unknown>[] | null | undefined;
  declare prefix: SchemeValue;
  /* Do not interleave another command between checking a replica selection and resolving its row.
     Once this command blocks, it must already have captured the identity, not just its position. */
  resolvingSelection = false;
  revoked = false;
  constructor(sched: Scheduler, opts: ThreadOptions) {
    this.sched = sched;
    this.id = nextId++;
    this.name = opts.name || ('thread-' + this.id);
    this.kind = opts.kind || 'background';           // command | background
    this.client = opts.client || null;                 // the client the command runs for, if any
    this.frame = opts.frame ?? null;
    this.rid = opts.rid === undefined ? null : opts.rid;
    this.by = opts.by || { kind: 'server', thread: this.name };
    this.ts = new sched.S.ThreadState(this.name);
    this.ts.data = { current: opts.buffer || null, echo: '', inhibitRO: false };
    this.state = 'new';                                 // new | runnable | running | blocked | suspended | done
    this.waiting = null;                                // what a blocked thread waits for (a string)
    this.gen = null; this.resume = null; this.waitToken = 0;
    this.remainingMs = opts.deadlineMs === undefined || opts.deadlineMs === null ? Infinity : opts.deadlineMs;
    this.runnableMs = 0; this.startedAt = Date.now();
    this.held = new Set(); this.holdSince = 0; this.owned = new Set();     // mutexes held, released at the end
    this.suspend = null;                                // the Suspend yielded, while suspended
    /* debug-on-error (R4.35, R13.10): commands run for a frame may suspend in the debugger; cli calls and background threads report. */
    this.result = undefined; this.error = null; this.debugOnError = opts.debugOnError !== undefined ? opts.debugOnError : this.kind === 'command' && !!this.client && this.client.kind === 'frame';
    this.evaluation = opts.evaluation === true;
    this.done = new Promise((resolve, reject) => { this.resolveDone = resolve; this.rejectDone = reject; });
    this.done.catch(() => {});                          // joiners see the error through thread-join
    this.ask = null;                                    // the pending ask {resolve, reject}, if any
  }
  promptedText(text: string) { if (this.frame && !this.frame.closed) this.editorInput = text; }
  takePromptedText(text: string) {
    if (!this.frame || this.frame.closed || this.editorInput !== text) return false;
    this.editorInput = null;
    return true;
  }
  toString() { return `#<thread ${this.id} ${this.name}>`; }
  __print() { return this.toString(); }
  get alive() { return this.state !== 'done'; }
  /* Deliver condition C to the thread at its next step (quit, timeout, thread-cancelled). */
  interrupt(c: SchemeValue): boolean {
    if (!this.alive) return false;
    if (this.ts.unwinding) return false;
    const S = this.sched.S;
    if (c instanceof S.Interrupt || (c instanceof S.Unwind && c.tag === this.abortTag) ||
        (c instanceof S.SchemeError && (c.kind === 'quit' || c.kind === 'thread-cancelled'))) {
      this.ts.unwinding = true;
      this.sched.Ed.cancelLifecycleTask(this.ts);
    }
    if (this.state === 'blocked' || this.state === 'suspended') {
      if (this.state === 'suspended' && this.sched.onUnsuspend) this.sched.onUnsuspend(this);
      this.waitToken++; this.resume = { throw: c }; this.ask = null; this.suspend = null; this.waiting = null; this.sched.ready(this);
    } else this.pendingThrow = c;
    return true;
  }
  /* Kill: invoke the thread's abort restart (R4.37). */
  kill(): boolean {
    if (!this.alive) return false;
    const S = this.sched.S;
    return this.interrupt(new S.Unwind(this.abortTag, this.abortRestart, []));
  }
  /* A revoked debugger command has lost access to its activation. Close its generator without
     delivering a Scheme condition or running user-supplied dynamic-wind cleanup. */
  revoke(): void {
    if (!this.alive || this.revoked) return;
    this.revoked = true;
    if (!this.ts.unwinding) {
      this.ts.unwinding = true;
      this.sched.Ed.cancelLifecycleTask(this.ts);
    }
    if (this.state === 'blocked' || this.state === 'suspended') {
      if (this.state === 'suspended') this.sched.onUnsuspend?.(this);
      this.waitToken++; this.ask = null; this.suspend = null; this.waiting = null;
      this.sched.ready(this);
    }
  }
  info(): ThreadInfo {
    return { id: this.id, name: this.name, kind: this.kind, state: this.state, waiting: this.waiting, client: this.client ? this.client.cid : null, rid: this.rid,
      runnableMs: Math.round(this.runnableMs), remainingMs: this.remainingMs === Infinity ? null : Math.round(this.remainingMs), held: [...this.held].map(sb => sb.id), startedAt: this.startedAt };
  }
}

export class Scheduler {
  declare server: Server;
  declare log: Log;
  declare L: Lisp;
  declare S: Scheme;
  declare Ed: Edwin;
  declare threads: Map<number, Thread>;
  private newest = 0;
  declare queue: Thread[];
  declare current: Thread | null;
  declare scheduled: boolean;
  declare main: ThreadState;
  declare lag: ReturnType<typeof monitorEventLoopDelay>;
  declare acks: number[];
  declare timers: Map<symbol, Timer>;
  declare idleTimers: Set<Timer>;
  declare lastInputAt: number;
  declare stopping: boolean;
  /* Set by debug.mts: a thread stopped at a condition (S.Suspend), and a suspended thread resumed by other means. */
  declare onSuspend: ((t: Thread, y: SchemeValue) => unknown) | undefined;
  declare onUnsuspend: ((t: Thread) => void) | undefined;
  constructor(server: Server) {
    this.server = server; this.log = server.log; this.L = server.L; this.S = server.L.S; this.Ed = server.Ed;
    this.threads = new Map(); this.queue = []; this.current = null; this.scheduled = false;
    this.main = this.S.threadState;
    this.main.data = { current: null, echo: '', inhibitRO: false };
    this.lag = monitorEventLoopDelay({ resolution: 10 }); this.lag.enable();
    this.acks = [];                                     // recent ack latencies (ms), R15.11
    this.timers = new Map(); this.idleTimers = new Set(); this.lastInputAt = Date.now();
    this.stopping = false;
  }

  /* ---------- threads ---------- */
  /* Start a thread running BODY, a generator function of the thread, under an abort restart. */
  spawn(body: ThreadBody, opts: ThreadOptions = {}): Thread {
    const S = this.S, t = new Thread(this, opts);
    const tag: object = {};
    t.abortTag = tag;
    t.abortRestart = new S.Restart(S.intern('abort'), opts.kind === 'command' ? 'Abort the command.' : 'Abort the thread.', null, () => ABORTED, tag, true);
    const self = this;
    t.gen = (function* () {
      const r = yield* S.establishG([t.abortRestart], tag, function* () { return yield* body(t); });
      if (r === ABORTED) throw new Aborted();
      return r;
    })();
    const older = this.threads.get(this.newest);
    if (older) { older.newer = t.id; t.older = older.id; }
    this.newest = t.id;
    this.threads.set(t.id, t);
    this.ready(t);
    if (t.frame) {
      const stop = t.frame.onClose(() => t.interrupt(new S.SchemeError('quit', 'The calling editor frame closed', [])));
      void t.done.then(stop, stop);
    }
    return t;
  }
  /* Queue T. A command thread whose event-loop break is over goes first (FRONT: nothing else runs while a
     command runs, R4.39); a thread resuming from a blocking point queues behind the runnable ones. */
  ready(t: Thread, front: boolean = false): void {
    if (t.state === 'done') return;
    t.state = 'runnable';
    if (front && t.resolvingSelection) this.queue.unshift(t);
    else if (front) { let i = 0; while (i < this.queue.length && this.queue[i].kind === 'command') i++; this.queue.splice(i, 0, t); }
    else this.queue.push(t);
    this.schedule();
  }
  schedule(): void { if (this.scheduled || this.stopping) return; this.scheduled = true; setImmediate(() => { this.scheduled = false; this.pump(); }); }
  pump(): void {
    const t = this.queue.shift();
    if (!t) return;
    if (t.state !== 'runnable') { this.schedule(); return; }
    this.step(t);
    if (this.queue.length) this.schedule();
  }
  step(t: Thread): void {
    const S = this.S;
    const now = performance.now();
    const slice = t.kind === 'command' ? COMMAND_BREAK_MS : SLICE_MS;
    t.ts.sliceEnd = now + slice;
    let budget = t.remainingMs;
    if (t.held.size) budget = Math.min(budget, Math.max(0, HOLD_MS - (t.runnableMs - t.holdSince)));
    t.ts.deadlineAt = t.ts.unwinding || budget === Infinity ? Infinity : now + budget;
    t.ts.canSuspend = !t.ts.unwinding;
    t.state = 'running'; this.current = t;
    let r: IteratorResult<SchemeValue, SchemeValue> | undefined, threw: unknown = null;
    let how = t.resume; t.resume = null;
    if (t.pendingThrow) { how = { throw: t.pendingThrow }; t.pendingThrow = null; }
    this.L.resetOps();
    S.switchTo(t.ts);
    try {
      r = t.revoked ? t.gen!.return(undefined)
        : how && how.throw !== undefined ? t.gen!.throw(how.throw) : t.gen!.next(how?.value);
    }
    catch (e) { threw = e; }
    const end = performance.now();
    t.runnableMs += end - now;
    if (t.remainingMs !== Infinity) t.remainingMs = Math.max(0, t.remainingMs - (end - now));
    if (S.threadState !== this.main) S.switchTo(this.main);
    this.current = null;
    if (t.revoked) {
      if (r && !r.done) this.ready(t);
      else this.finish(t, new Aborted(), undefined);
      return;
    }
    if (threw !== null) { this.finish(t, threw, undefined); return; }
    if (r!.done) { this.finish(t, null, r!.value); return; }
    const y = r!.value;
    if (y === S.PREEMPT) { this.ready(t, t.kind === 'command'); return; }
    t.resolvingSelection = false;
    if (y instanceof S.Block) {
      t.state = 'blocked'; t.waiting = y.what || 'a promise';
      this.release(t);
      const token = ++t.waitToken;
      Promise.resolve(y.promise).then(
        (v: SchemeValue) => { if (t.waitToken === token && t.state === 'blocked') { t.resume = { value: v }; t.waiting = null; this.ready(t); } },
        (e: unknown) => { if (t.waitToken === token && t.state === 'blocked') { t.resume = { throw: e }; t.waiting = null; this.ready(t); } });
      return;
    }
    if (y instanceof S.Suspend || (t.evaluation && y instanceof S.StepPause)) {
      t.state = 'suspended'; t.waiting = 'the debugger'; t.suspend = y;
      this.release(t);
      if (this.onSuspend) { try { this.onSuspend(t, y); } catch (e) { this.log.error('debugger', { error: e.stack || String(e) }); this.resumeThread(t, { throw: y instanceof S.Suspend ? y.condition : e }); } }
      else this.resumeThread(t, { value: undefined });
      return;
    }
    /* Anything else yielded is a bug in a primitive: treat it as a value. */
    t.resume = { value: y }; this.ready(t);
  }
  finish(t: Thread, error: unknown, value: SchemeValue): void {
    this.Ed.finishLifecycleTask(t.ts);
    t.state = 'done'; t.waiting = null; t.suspend = null;
    this.release(t);
    /* A mutex a finished thread still holds is released, so a forgotten mutex-unlock! blocks nobody for good. */
    for (const m of t.owned) { m.owner = null; const w = m.waiters.shift(); if (w && w.wake) w.wake(true); }
    t.owned.clear();
    const older = this.threads.get(t.older), newer = this.threads.get(t.newer);
    if (older) older.newer = t.newer;
    if (newer) newer.older = t.older; else this.newest = t.older;
    this.threads.delete(t.id);
    const settle = () => {
      if (error !== null) { t.error = error; t.rejectDone(error); if (t.kind === 'background' && !(error instanceof Aborted)) this.reportBackground(t, error); }
      else { t.result = value; t.resolveDone(value); }
    };
    /* The result waits for the thread's sequenced edits to reach the journal (R4.41 with R16.7): a caller
       never hears success before its edit is durable, and a journal failure turns the result into that error. */
    const flushes = t.flushes; t.flushes = null;
    if (flushes && flushes.length) Promise.all(flushes).then(errs => { const bad = errs.find(e => e); if (bad && error === null) error = bad; settle(); });
    else settle();
  }
  reportBackground(t: Thread, e: SchemeValue): void {
    const S = this.S;
    if (e instanceof S.Unwind || e instanceof Aborted) return; // aborted
    const report = e instanceof S.SchemeError ? S.errorMessage(e) : e instanceof S.Raise ? 'raised ' + S.write(e.obj) : (e && e.message) || String(e);
    this.log.warn('thread', { thread: t.name, event: 'error', report });
    try { this.Ed.message(`Thread ${t.name}: ${report}`); } catch (x) { /* no echo area */ }
  }
  /* The debugger (or anything holding a suspended thread) lets it go on: {value} continues a continuable
     condition, {throw} delivers a condition or an Unwind to a restart. */
  resumeThread(t: Thread, how: Resume): boolean {
    if (t.state !== 'suspended') return false;
    t.suspend = null; t.waiting = null; t.resume = how; this.ready(t); return true;
  }

  /* ---------- held buffers (R4.41) ---------- */
  hold(t: Thread, sb: SBuf): Hold {
    if (sb.hold && sb.hold.thread !== t) this.flush(sb);
    if (!sb.hold) sb.hold = { thread: t, ops: [] };
    if (!t.held.has(sb)) { if (!t.held.size) t.holdSince = t.runnableMs; t.held.add(sb); }
    return sb.hold;
  }
  /* Sequence the holder's pending edits of SB as one batch (nothing if there are none). */
  flush(sb: SBuf): Promise<unknown> | null {
    const h = sb.hold; if (!h) return null;
    const { ops } = h;
    if (!ops.length) return null;
    h.ops = [];
    const seq = this.server.buffers.seq;
    const entry = seq.recordApplied(sb, ops, h.thread.by);
    /* The promise settles when the batch is on disk (or rolled back): null, or the commit's error. */
    const p = seq.commit(sb, entry, null).then(() => null, (e: Error) => { this.log.error('hold', { buf: sb.id, error: e.message }); return e; });
    (h.thread.flushes || (h.thread.flushes = [])).push(p);
    return p;
  }
  /* A blocking point or the end of thread T: its edits are sequenced, the buffers released and the
     waiting client edits applied in order. */
  release(t: Thread): void {
    if (!t.held.size) return;
    const held = [...t.held]; t.held.clear();
    for (const sb of held) {
      if (!sb.hold || sb.hold.thread !== t) continue;
      this.flush(sb);
      sb.hold = null;
      this.server.buffers.seq.drainHeld(sb);
    }
  }

  /* ---------- running Scheme for clients ---------- */
  deadlineFor(client: Client | null | undefined): number | null { return client ? (client.kind === 'cli' ? DEADLINE_CLI_MS : DEADLINE_FRAME_MS) : null; }
  byFor(client: Client | null | undefined, t?: Thread): By {
    if (!client) return { kind: 'server', thread: t ? t.name : 'server' };
    const by: By & { via?: string } = client.by(); by.via = 'server'; return by;
  }
  /* The buffer a call runs in: ctx/buf names a shared buffer, else the server's own current buffer. */
  bufferFor(buf: unknown): EdBuffer | null {
    if (typeof buf === 'string') { const sb = this.server.buffers.byId.get(buf); if (sb) return sb.ed; }
    return null;
  }
  /* Evaluate the forms of TEXT in the image for CLIENT: a command thread; the result object of §7.4. */
  evalForms(client: Client, text: string, { buf, ctx = {}, deadlineMs, name: nm, evaluation }: EvalOptions = {}): Promise<CallResult> {
    const { L, S } = this;
    let forms: SchemeValue[] | undefined;
    if (!evaluation) {
      try { forms = L.readAll(text); } catch (e) { return Promise.resolve(this.errorResult(e, null, null, '', client)); }
    }
    const rid = ctx.rid;
    const outParts: string[] | null = evaluation ? null : [];
    let outputLeft = LIVE_OUTPUT_BYTES, outputTruncated = false;
    const port = S.makeOutputPort((s: string) => {
      if (outParts) outParts.push(s);
      else if (rid && !outputTruncated) {
        for (let i = 0; i < s.length && outputLeft > LIVE_OUTPUT_ENVELOPE && !client.closed;) {
          let end = Math.min(i + LIVE_OUTPUT_CHUNK, i + Math.floor((outputLeft - LIVE_OUTPUT_ENVELOPE) / 6), s.length);
          if (end < s.length && s.charCodeAt(end - 1) >= 0xd800 && s.charCodeAt(end - 1) <= 0xdbff &&
              s.charCodeAt(end) >= 0xdc00 && s.charCodeAt(end) <= 0xdfff) end--;
          if (end === i) break;
          client.sendBulkish({ t: 'scheme-output', rid, text: s.slice(i, end) });
          outputLeft -= LIVE_OUTPUT_ENVELOPE + 6 * (end - i);
          i = end;
          if (i === s.length) return;
        }
        if (s.length && !client.closed) {
          outputTruncated = true;
          client.sendBulkish({ t: 'scheme-output', rid, text: LIVE_OUTPUT_TRUNCATED });
        }
      }
    }, 'call');
    const t = this.spawn(function* (thread) {
      thread.sched.applyCtx(thread, ctx);
      const undo = S.bindDyn(S.currentOutputPort, port);
      try {
        if (evaluation) {
          thread.ts.liveEvaluation = true;
          if (evaluation.step) thread.ts.stepper = S.createStepper('into');
        }
        let v = S.UNSPEC;
        for (const f of (forms ??= S.readAll(text, evaluation?.source))) v = yield* S.evalFormG(f);
        return v;
      } finally { undo(); }
    }, { kind: 'command', client, frame: ctx.editorFrame, rid, name: nm || 'call', by: this.byFor(client),
      deadlineMs: deadlineMs === undefined ? this.deadlineFor(client) : deadlineMs, buffer: this.bufferFor(buf),
      evaluation: !!evaluation, debugOnError: evaluation ? false : undefined });
    this.holdCurrent(t);
    return t.done.then(v => {
      const msg = t.ts.data!.echo;
      const note = this.server.image.record(client.by(), forms!);
      if (evaluation && rid && !client.closed) this.server.debugger.rememberValue(client, rid, v, evaluation.repl === true);
      const r: CallResult = { value: evaluation ? S.writePreview(v) : S.write(v) };
      const out = outParts?.join('');
      if (out) r.out = out;
      const m = [msg, note].filter(Boolean).join('\n'); if (m) r.msg = evaluation ? clip(m, 4096) : m;
      return r;
    }, e => {
      const res = this.errorResult(e, t, outParts, t.ts.data!.echo, client);
      if (evaluation && rid && !client.closed && res.error?.condition !== 'quit' && res.error?.condition !== 'aborted') {
        this.server.debugger.rememberError(client, rid, t, e);
      }
      return res;
    });
  }
  isServerCommand(cmd: string): boolean { const f = this.L.fnOrNull(this.S.intern(cmd)); return !!f && f.interactive !== undefined && (f.where === 'server' || f.where === 'both'); }
  /* Run the server command named CMD (a Scheme command declared :where 'server) for CLIENT. */
  runCommand(client: Client, cmd: string, args: unknown, ctx: CallCtx, buf: string | undefined,
      native?: { run: ThreadBody; track(t: Thread): void }): Promise<CallResult> {
    const { L, S } = this;
    const f = native ? null : L.fnOrNull(S.intern(cmd));
    if (!native && (!f || !this.isServerCommand(cmd))) throw new ProtoError('bad_request', `unknown command ${cmd}`);
    const debugUI = cmd.startsWith('debugger-') || cmd.startsWith('inspector-');
    const self = this;
    const outParts: string[] = [];
    const port = S.makeOutputPort((s: string) => outParts.push(s), 'call');
    const sargs = (Array.isArray(args) ? args : []).map(a => jsonToScheme(S, a));
    const t = this.spawn(function* (thread) {
      if (!native && client.kind === 'frame' && self.Ed.symProp(cmd, 'server-row-target')) {
        const sb = buf && self.server.buffers.byId.get(buf);
        if (!sb || sb.ed !== thread.ts.data!.current || sb.ver !== ctx.ver || sb.hold?.ops.length || !Number.isInteger(ctx.point))
          throw new S.SchemeError('user-error', 'The listing changed or is not current; select the row again', []);
        thread.resolvingSelection = true;
      }
      self.applyCtx(thread, ctx);
      const undo = S.bindDyn(S.currentOutputPort, port);
      try {
        if (native) return yield* native.run(thread);
        if (f && !sargs.length && f.interactive !== undefined && f.interactive !== '') return yield* self.callInteractivelyG(f);
        return yield* S.applyG(f, sargs);
      } finally { undo(); }
    }, { kind: 'command', client, frame: ctx.editorFrame, rid: ctx.rid, name: cmd, by: this.byFor(client), deadlineMs: this.deadlineFor(client), buffer: this.bufferFor(buf),
      debugOnError: debugUI ? false : undefined });
    native?.track(t);
    this.holdCurrent(t);
    return t.done.then(v => {
      const r: CallResult = native ? v : { value: debugUI ? S.writePreview(v) : S.write(v) };
      const out = outParts.join(''); if (out) r.out = out;
      const msg = t.ts.data!.echo; if (msg && r.msg === undefined) r.msg = msg;
      return r;
    }, e => {
      if (native && e instanceof ProtoError) throw e;
      return this.errorResult(e, t, outParts, t.ts.data!.echo, client);
    });
  }
  /* A thread's current buffer is held from the moment it is made current (R4.41). */
  holdCurrent(t: Thread): void {
    const b = t === this.current ? this.Ed.E.current : t.ts.data!.current;
    if (!b) return;
    const sb = this.server.buffers.ofEd(b);
    if (sb && !sb.special) this.hold(t, sb);
  }
  /* The caller's point, mark and prefix (§7.4 ctx) land in the thread's current buffer. */
  applyCtx(t: Thread, ctx: CallCtx | undefined): void {
    const b = t.ts.data!.current;
    if (!b || !ctx) return;
    if (Number.isInteger(ctx.point)) b.pt = Math.max(0, Math.min(b.rope.length, (ctx.point as number) - 1));
    if (Number.isInteger(ctx.mark)) { b.mark = Math.max(0, Math.min(b.rope.length, (ctx.mark as number) - 1)); b.markActive = true; }
    else if (t.frame && Number.isInteger(ctx.point)) { b.mark = null; b.markActive = false; }
    if (ctx.prefix !== undefined && ctx.prefix !== null) t.prefix = ctx.prefix;
  }
  errorResult(e: unknown, t: Thread | null, outParts: string[] | null, msg: string, client: Client | null): CallResult {
    const { S } = this;
    let error: Condition & { thread?: number };
    if (t?.evaluation) {
      const condition = Aborted.has(e) || S.isUnwind(e) ? 'aborted' : S.Interrupt.has(e) ? 'quit' : S.liveConditionKind(e) ?? 'error';
      const report = condition === 'aborted' ? 'Aborted' : condition === 'quit' ? 'Quit' : S.liveErrorMessage(e);
      const backtrace: string[] = [];
      try {
        if (condition !== 'aborted' && condition !== 'quit') {
          for (const f of (S.conditionBacktrace(e) ?? []).slice(0, 40)) {
            backtrace.push(clip(`${S.debugProcName(f.proc)}${f.loc ? ` (${f.loc.file || ''}:${f.loc.line})` : ''}`, 512));
          }
        }
      } catch { /* the condition and its report still reach the caller */ }
      error = { condition, report, restarts: [], backtrace };
    } else {
      error = this.server.conditionOf(e);
      if (e instanceof Aborted || (t && e instanceof S.Unwind)) { error.condition = 'aborted'; error.report = 'Aborted'; error.backtrace = []; }
    }
    if (t) error.thread = t.id;
    const r: CallResult = { error };
    const out = outParts?.join(''); if (out) r.out = out;
    if (msg) r.msg = t?.evaluation ? clip(msg, 4096) : msg;
    this.log.info('call', { kind: client ? client.kind : 'server', condition: error.condition });
    return r;
  }

  /* ---------- ask (R4.29, §7.4) ---------- */
  /* Ask the frame of thread T for input; the thread blocks until answer{rid, value|quit}. */
  *askG(t: Thread | null, kind: string, prompt: string, init?: unknown, table?: string[] | null, preview?: string): SchemeGen {
    const S = this.S;
    if (!t) throw new S.SchemeError('user-error', `Cannot read input here: ${prompt}`, []);
    if (t.ts.unwinding && t.client?.closed) return false;
    const headlessReview = kind === 'tangle-review' && t.client?.kind === 'cli' && t.client.caps.tangleReview === true;
    if (!t.client || t.client.closed || (t.client.kind !== 'frame' && !headlessReview) || t.frame?.closed) throw new S.SchemeError('user-error', `No frame to ask: ${prompt}`, []);
    if (t.rid === null) throw new S.SchemeError('user-error', `No call to ask through: ${prompt}`, []);
    if (t.ask) throw new S.SchemeError('error', 'Command attempted to use minibuffer while in minibuffer', []);
    const msg: AskMsg = { t: 'ask', rid: t.rid, kind, prompt };
    if (init !== undefined && init !== false && init !== null) msg.init = init;
    if (table !== undefined && table !== null) msg.table = table;
    if (preview !== undefined) msg.preview = preview;
    const p = new Promise((resolve, reject) => { t.ask = { resolve, reject, kind }; });
    t.client.send(msg);
    try { return yield new S.Block(p, 'an answer'); }
    finally { t.ask = null; }
  }
  async lifecycleReview(t: Thread | null, prompt: string, check: () => void,
      cancel: { cancelled: boolean; onCancel: (() => void) | null }): Promise<boolean> {
    const S = this.S, client = t?.client, frame = t?.frame;
    if (!t?.alive || t.ts.unwinding || t.rid === null || !client || client.closed || !frame || frame.closed ||
        client.kind !== 'frame' || client.caps.lifecycleReview !== true)
      throw new S.SchemeError('user-error', 'This operation needs an attached frame that supports lifecycle review', []);
    if (t.ask) throw new S.SchemeError('error', 'Command attempted to use minibuffer while in minibuffer', []);
    check();
    if (cancel.cancelled) return false;
    const receipt = randomUUID(), { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const ask: PendingAsk = { kind: 'lifecycle-review', receipt, resolve, reject };
    t.ask = ask;
    cancel.onCancel = () => resolve(false);
    client.send({ t: 'ask', rid: t.rid, kind: ask.kind, prompt, init: receipt });
    try {
      const answer = await promise;
      if (cancel.cancelled || !t.alive || frame.closed || client.closed) return false;
      check();
      return answer === true;
    } finally {
      cancel.onCancel = null;
      if (t.ask === ask) t.ask = null;
    }
  }
  onAnswer(client: Client, msg: WireMessage): void {
    const S = this.S;
    const t = this.threadOfCall(client, msg.rid);
    if (!t || !t.ask || t.frame && (t.frame.closed || msg.frame !== t.frame.id)) return;
    if (msg.quit === true && t.evaluation && t.interrupt(new S.Interrupt())) return;
    const a = t.ask, value = msg.value;
    let answer = value;
    if (a.receipt && msg.quit !== true) {
      if (!isObj(value) || value.receipt !== a.receipt || typeof value.approved !== 'boolean') return;
      answer = value.approved;
    }
    t.ask = null;
    if (msg.quit === true && !t.ts.unwinding) a.reject(new S.SchemeError('quit', 'Quit', []));
    else a.resolve(msg.quit === true || answer === undefined ? false : answer);
  }
  onInterrupt(client: Client, msg: WireMessage): void {
    const S = this.S;
    const quit = (t: Thread) => t.evaluation ? new S.Interrupt() : new S.SchemeError('quit', 'Quit', []);
    if (typeof msg.rid === 'string') { const t = this.threadOfCall(client, msg.rid); if (t) t.interrupt(quit(t)); return; }
    for (const t of this.threads.values()) if (t.client === client && t.kind === 'command') t.interrupt(quit(t));
  }
  threadOfCall(client: Client, rid: unknown): Thread | null { for (const t of this.threads.values()) if (t.client === client && t.rid === rid) return t; return null; }
  /* call-interactively for a server command: the interactive spec's readers go through ask. */
  *callInteractivelyG(f: SchemeValue): SchemeGen {
    const { L, S, Ed } = this;
    let spec = f.interactive;
    if (spec === undefined) throw new S.SchemeError('wrong-type-argument', `${f.procName || 'procedure'} is not a command`, []);
    let args: SchemeValue[];
    if (typeof spec === 'function' && !spec.jsSpec) spec = yield* S.applyG(spec, []);
    if (typeof spec === 'string') args = yield* this.specArgsG(spec);
    else if (spec === false || spec === undefined || spec === S.UNSPEC) args = [];
    else if (typeof spec === 'function') throw new S.SchemeError('error', 'This command reads its arguments in a frame only', []);
    else args = S.arr(spec);
    return yield* S.applyG(f, args);
  }
  *specArgsG(spec: string): Generator<SchemeValue, SchemeValue[], SchemeValue> {
    const { L, S, Ed } = this, E = Ed.E, t = this.current;
    const out: SchemeValue[] = [];
    const items = spec.split('\n').filter(x => x).map(x => x.replace(/^[*^@]+/, ''));
    const str = (kind: string, prompt: string, init: string, table?: string[]) => this.askG(t, kind, prompt, init, table);
    const names = (f: () => SchemeValue): string[] | undefined => { try { return S.arr(f()).map((x: SchemeValue) => x instanceof S.Sym ? x.name : String(x)); } catch (e) { return undefined; } };
    for (const item of items) {
      if (!item) continue;
      const code = item[0], prompt = item.slice(1);
      switch (code) {
        case 'p': out.push(Ed.prefixNumeric(t && t.prefix !== undefined ? t.prefix : null)); break;
        case 'P': out.push(t && t.prefix !== undefined && t.prefix !== null ? t.prefix : false); break;
        case 'r': { const b = E.current; if (b.mark === null) throw new S.SchemeError('error', 'The mark is not set now, so there is no region', []); out.push(Math.min(b.pt, b.mark) + 1, Math.max(b.pt, b.mark) + 1); break; }
        case 'd': out.push(E.current.pt + 1); break;
        case 'm': if (E.current.mark === null) throw new S.SchemeError('error', 'The mark is not set now', []); out.push(E.current.mark + 1); break;
        case 'i': out.push(false); break;
        case 's': case 'M': {
          const text = String(yield* str('string', prompt, ''));
          t?.promptedText(text);
          out.push(text);
          break;
        }
        case 'n': { const v = String(yield* str('number', prompt, '')); const n = Number(v); if (v.trim() === '' || isNaN(n)) throw new S.SchemeError('error', 'Please enter a number.', []); out.push(n); break; }
        case 'N': if (t && t.prefix !== undefined && t.prefix !== null) out.push(Ed.prefixNumeric(t.prefix)); else { const v = String(yield* str('number', prompt, '')); out.push(Number(v) || 0); } break;
        case 'x': out.push(L.read(String(yield* str('string', prompt, '')))); break;
        case 'X': out.push(yield* S.evalFormG(L.read(String(yield* str('string', prompt, ''))))); break;
        case 'C': out.push(S.intern(String(yield* str('completing', prompt, '', names(Ed.commandNames))))); break;
        case 'a': out.push(S.intern(String(yield* str('completing', prompt, '', names(Ed.functionNames))))); break;
        case 'S': out.push(S.intern(String(yield* str('string', prompt, '')))); break;
        case 'v': out.push(S.intern(String(yield* str('completing', prompt, '', names(Ed.variableNames))))); break;
        case 'b': case 'B': out.push(String(yield* str('completing', prompt, '', names(Ed.bufferNames)))); break;
        case 'f': case 'F': out.push(String(yield* str('string', prompt, ''))); break;
        case 'k': case 'K': case 'c': case '<': out.push(String(yield* str('char', prompt, ''))); break;
        default: throw new S.SchemeError('error', `Unknown interactive code ${code}`, []);
      }
    }
    return out;
  }

  /* ---------- timers (R4.46) ---------- */
  noteInput(): void { this.lastInputAt = Date.now(); for (const tm of this.idleTimers) { tm.fired = false; this.armIdle(tm); } }
  makeTimer(fn: SchemeValue, args: SchemeValue[], { at, repeat, idle, label }: TimerOptions): TimerObject {
    const id = Symbol('timer');
    const tm: Timer = { id, fn, args, repeat, idle: !!idle, handle: null, fired: false, label: label || 'timer', __print: () => '#<timer>' };
    const obj = { __print: () => `#<timer ${tm.label}>`, id, timer: tm };
    this.timers.set(id, tm);
    if (idle) { tm.secs = at; this.idleTimers.add(tm); this.armIdle(tm); }
    else {
      const fire = () => {
        this.fireTimer(tm);
        if (typeof repeat === 'number' && repeat > 0 && this.timers.has(id)) after(repeat * 1000, fire, h => { tm.handle = h; });
        else this.timers.delete(id);
      };
      after(Math.max(0, at), fire, h => { tm.handle = h; });
    }
    return obj;
  }
  armIdle(tm: Timer): void {
    if (tm.handle) clearTimeout(tm.handle);
    if (tm.fired && !tm.repeat) return;
    const wait = Math.max(0, tm.secs! * 1000 - (Date.now() - this.lastInputAt));
    after(wait, () => {
      if (!this.timers.has(tm.id)) return;
      if (Date.now() - this.lastInputAt < tm.secs! * 1000) { this.armIdle(tm); return; }
      tm.fired = true; this.fireTimer(tm);
      if (!tm.repeat) { this.timers.delete(tm.id); this.idleTimers.delete(tm); }
    }, h => { tm.handle = h; });
  }
  fireTimer(tm: Timer): void {
    const S = this.S;
    this.spawn(function* () { return yield* S.applyG(tm.fn, tm.args); }, { kind: 'background', name: tm.label, debugOnError: false });
  }
  cancelTimer(obj: SchemeValue): boolean {
    const tm: Timer | null | undefined = obj && obj.timer ? obj.timer : (obj && obj.id ? this.timers.get(obj.id) : null);
    if (!tm) return false;
    if (tm.handle) clearTimeout(tm.handle);
    this.timers.delete(tm.id); this.idleTimers.delete(tm);
    return true;
  }

  /* ---------- status (R15.11) ---------- */
  noteAck(ms: number): void { this.acks.push(ms); if (this.acks.length > 500) this.acks.splice(0, this.acks.length - 500); }
  p95(xs: number[]): number | null { if (!xs.length) return null; const a = [...xs].sort((x, y) => x - y); return Math.round(a[Math.min(a.length - 1, Math.floor(a.length * 0.95))] * 100) / 100; }
  status(): SchedulerStatus {
    const lag = this.lag.count ? Math.round(this.lag.percentile(95) / 1e4) / 100 : null;
    return { loopLagP95Ms: lag, ackP95Ms: this.p95(this.acks), threads: this.threads.size, threadsSuspended: [...this.threads.values()].filter(t => t.state === 'suspended').length };
  }
  shutdown(): void {
    this.stopping = true;
    for (const tm of this.timers.values()) if (tm.handle) clearTimeout(tm.handle);
    this.timers.clear(); this.idleTimers.clear();
    for (const t of [...this.threads.values()]) { t.state = 'done'; t.rejectDone(new Error('edwind is stopping')); }
    this.threads.clear(); this.queue.length = 0;
    this.lag.disable();
  }
}

/* Scheme values as JSON for the wire: symbols as strings, alists with symbol keys as objects, other lists as arrays. */
export function schemeToJson(S: Scheme, v: SchemeValue, depth: number = 0): unknown {
  if (depth > 64) return null;
  if (v === S.NIL) return [];
  if (v === S.UNSPEC || v === undefined) return null;
  if (v instanceof S.Sym) return v.name;
  if (v instanceof S.Char) return String.fromCodePoint(v.code);
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof S.Pair) {
    const items = S.arr(v);
    if (items.length && items.every((p: SchemeValue) => p instanceof S.Pair && p.car instanceof S.Sym)) { const o: Record<string, unknown> = {}; for (const p of items) o[p.car.name] = schemeToJson(S, p.cdr, depth + 1); return o; }
    return items.map((x: SchemeValue) => schemeToJson(S, x, depth + 1));
  }
  if (Array.isArray(v)) return v.map(x => schemeToJson(S, x, depth + 1));
  if (v instanceof Map) { const o: Record<string, unknown> = {}; for (const [k, x] of v) o[typeof k === 'string' ? k : S.write(k)] = schemeToJson(S, x, depth + 1); return o; }
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  return S.write(v);
}

/* ---------- the module ---------- */
export async function install(server: Server): Promise<void> {
  const { L, Ed } = server, S = L.S, E = Ed.E;
  const sched = new Scheduler(server);
  server.threads = sched;
  S.watchdog.limitMs = Infinity;                       // deadlines replace the frame watchdog (R14.13)

  /* Thread state the evaluator does not own: the current buffer, the echo area, inhibit-read-only. */
  S.hooks.threadSwitch = (prev: ThreadState, next: ThreadState) => {
    prev.data = { current: E.current, echo: E.echo, inhibitRO: E.inhibitRO };
    const d = (next.data || sched.main.data)!;
    if (d.current && (E.buffers.includes(d.current) || d.current === E.minibuf)) E.current = d.current;
    else if (!E.buffers.includes(E.current)) E.current = E.buffers[0] || E.current;
    E.echo = d.echo || ''; E.inhibitRO = !!d.inhibitRO;
  };
  /* Held buffers: a local edit from a thread, or making a shared buffer current, holds it. */
  const prevEdited = Ed.hooks.edited;
  Ed.hooks.edited = (b: EdBuffer, entry: { pos: number; del: string; ins: string } | null, batch?: { ops: readonly Op[]; ver: number }) => {
    if (prevEdited) prevEdited(b, entry, batch);
    const t = sched.current;
    if (!t || E.editOrigin !== 'local') return;
    const sb = server.buffers.ofEd(b);
    if (sb && !sb.special) {
      const { ops } = sched.hold(t, sb);
      if (entry) ops.push([entry.pos, entry.del, entry.ins]);
      else if (batch) for (const op of batch.ops) ops.push(op);
    }
  };
  const holdCurrent = () => { const t = sched.current; if (t) sched.holdCurrent(t); };
  for (const nm of ['set-buffer', 'switch-to-buffer']) { const f = L.fnOrNull(S.intern(nm)); if (f) { const inner = f; const wrapped = (args: SchemeValue[]) => { const r = inner(args); holdCurrent(); return r; }; Object.assign(wrapped, { procName: inner.procName, doc: inner.doc, params: inner.params, interactive: inner.interactive, where: inner.where }); S.gdef(nm, wrapped); } }
  const wcb = L.fnOrNull(S.intern('%with-current-buffer'));
  if (wcb && wcb.gen) { const g = wcb.gen; wcb.gen = function* (args: SchemeValue[]): SchemeGen { const saved = E.current; E.current = Ed.toBuffer(args[0]); holdCurrent(); E.current = saved; return yield* g(args); }; }
  /* Edits to held buffers wait; server batches flush the holder first; acks are timed (R15.11). */
  const seq = server.buffers.seq;
  seq.holdOf = (sb: SBuf) => (sb.hold ? sb.hold.thread : null);
  seq.flushHold = (sb: SBuf) => sched.flush(sb);
  const edit0 = seq.edit.bind(seq);
  seq.edit = async (client, sb, msg, wireBytes) => { const t0 = performance.now(); const r = await edit0(client, sb, msg, wireBytes); sched.noteAck(performance.now() - t0); return r; };
  server.statusProviders.push(() => sched.status());
  server.onMessage('answer', (client, msg) => sched.onAnswer(client, msg));
  server.onMessage('interrupt', (client, msg) => sched.onInterrupt(client, msg));
  server.onDisconnect(client => {
    for (const t of sched.threads.values()) {
      if (t.client === client && (t.evaluation || t.ask) && !t.interrupt(new S.Interrupt())) t.ask?.resolve(false);
    }
  });
  server.onInput = () => sched.noteInput();

  /* ---------- primitives (all server-only, R4.49) ---------- */
  const D = (nm: string, args: string, doc: string, fn: (args: SchemeValue[]) => SchemeValue, gen?: (args: SchemeValue[]) => SchemeGen) => { const f = L.D(nm, args, doc, fn); f.where = 'server'; if (gen) f.gen = gen; return f; };
  const blocking = (nm: string, args: string, doc: string, gen: (args: SchemeValue[]) => SchemeGen) => D(nm, args, doc, () => { throw new S.SchemeError('cannot-block', `${nm}: cannot wait here`, []); }, gen);
  const thr = (x: SchemeValue, who: string): Thread => { if (!(x instanceof Thread)) throw S.typeErr('thread', x, who); return x; };
  const secs = (x: SchemeValue, who: string): number => { const n = S.num(x, who); if (!(n >= 0)) throw new S.SchemeError('range-error', `${who}: seconds must be non-negative`, [x]); return n; };
  const sleep = (ms: number) => new Promise<void>(r => after(ms, r));
  const cur = () => sched.current;
  Ed.hooks.captureLifecycleReview = () => {
    const issuing = cur();
    return (prompt: string, check: () => void, cancel: { cancelled: boolean; onCancel: (() => void) | null }) =>
      sched.lifecycleReview(issuing, prompt, check, cancel);
  };

  D('get-shared-buffer-create', 'name', 'Get or create an ordinary journalled name: buffer on edwind.', ([value]) => {
    const name = S.str(value, 'get-shared-buffer-create');
    const sb = server.buffers.resolve('name:' + name, true) as SBuf;
    return Ed.toBuffer(sb.ed); // includes caller-specific visibility checks
  });
  blocking('present-buffer', 'buffer', 'Show a shared buffer at its point in the calling frame’s selected window after its edits have committed.', function* ([value]) {
    const b = Ed.toBuffer(value), sb = server.buffers.ofEd(b), t = cur();
    if (!sb) throw new S.SchemeError('user-error', 'present-buffer: not a shared buffer', []);
    const point = b.pt;
    const flushed = sched.flush(sb);
    if (flushed) {
      const error = yield new S.Block(flushed, 'present-buffer');
      if (error) throw error;
    }
    if (t?.client?.kind === 'frame' && t.rid && !t.client.closed && !t.frame?.closed && server.buffers.live(sb.id) === sb)
      t.client.send({ t: 'display', how: 'same-window', rid: t.rid, buf: sb.id, point });
    return b;
  });
  // The daemon's buffer-version counts every Edwin change; frames and row targets name sequenced versions.
  D('buffer-server-version', '&optional BUFFER', 'The sequenced version of shared BUFFER, the one a settled frame reports; #f for an unshared buffer or while a thread holds unsequenced edits to it.', ([value]) => {
    const sb = server.buffers.ofEd(Ed.toBuffer(value ?? false));
    return sb && !sb.hold?.ops.length ? sb.ver : false;
  });
  D('set-buffer-read-only!', 'flag [buffer]', 'Set editor read-only state without lifting edwind’s file or journal protections.', ([flag, value]) => {
    const b = Ed.toBuffer(value ?? false), sb = server.buffers.ofEd(b);
    if (!sb) b.readOnly = S.truthy(flag);
    else if (!sb.readOnly || sb.readOnly === 'buffer-read-only') sb.setReadOnly(S.truthy(flag) ? 'buffer-read-only' : false);
    return false;
  });

  D('current-thread', '', 'The running thread.', () => cur() || false);
  D('thread?', 'x', '#t if X is a thread.', ([x]) => x instanceof Thread);
  D('thread-name', 'thread', 'The name of THREAD.', ([t]) => thr(t, 'thread-name').name);
  /* thread-number, not thread-id: (thread-id) is the pool thread's index (src/pool.ts), #f outside a pool thread. */
  D('thread-number', 'thread', 'The number of THREAD: its id in %thread-info, unique for the life of the server.', ([t]) => thr(t, 'thread-number').id);
  D('thread-state', 'thread', 'One of runnable, running, blocked, suspended, done.', ([t]) => S.intern(thr(t, 'thread-state').state));
  D('thread-alive?', 'thread', '#t while THREAD has not finished.', ([t]) => thr(t, 'thread-alive?').alive);
  D('all-threads', '', 'Every live thread.', () => S.listOf([...sched.threads.values()]));
  const controlError = (t: Thread, client: Client | null): string | undefined => {
    if (t.state === 'suspended') return 'Act on the suspended thread with its current debugger stop receipt';
    if (t.evaluation && t.client && client && t.client !== client && client.kind !== 'cli')
      return 'That Scheme evaluation belongs to another client';
  };
  const controlled = (x: SchemeValue, who: string): Thread => {
    const t = thr(x, who), error = controlError(t, cur()?.client ?? null);
    if (error) throw new S.SchemeError('user-error', error, []);
    return t;
  };
  D('thread-kill', 'thread', 'Invoke the abort restart of THREAD (R4.37); use a debugger action if it is suspended.', ([t]) => controlled(t, 'thread-kill').kill());
  D('thread-interrupt', 'thread condition', 'Signal CONDITION in THREAD at its next step; use a debugger action if it is suspended.', ([t, c]) => controlled(t, 'thread-interrupt').interrupt(c instanceof S.SchemeError ? c : new S.SchemeError('quit', 'Quit', [])));
  D('make-thread', 'thunk [name]', 'Run THUNK on a new background thread (preempted every 5 ms, R4.40).', ([f, nm]) => {
    S.proc(f, 'make-thread');
    const parent = cur();
    return sched.spawn(function* () { return yield* S.applyG(f, []); }, { kind: 'background', name: nm === undefined || nm === false ? undefined : S.write(nm).replace(/^"|"$/g, ''), by: parent && parent.by.kind !== 'server' ? { ...parent.by } : undefined, debugOnError: false });
  });
  blocking('thread-join', 'thread [timeout]', 'Wait for THREAD to finish and return its value; its condition is re-signalled here; TIMEOUT seconds give the timeout condition.', function* ([t, to]) {
    thr(t, 'thread-join');
    if (t === cur()) throw new S.SchemeError('error', 'thread-join: a thread cannot join itself', []);
    let p = t.done.then((v: SchemeValue) => ({ ok: true, v }), (e: unknown) => ({ ok: false, e }));
    if (to !== undefined && to !== false) p = Promise.race([p, sleep(secs(to, 'thread-join') * 1000).then(() => ({ timeout: true }))]);
    const r = yield new S.Block(p, 'thread ' + t.name);
    if (r.timeout) throw new S.SchemeError('timeout', `thread-join: ${t.name} did not finish in time`, [t]);
    if (r.ok) return r.v;
    if (r.e instanceof Aborted || r.e instanceof S.Unwind) throw new S.SchemeError('thread-cancelled', `Thread ${t.name} was aborted`, [t]);
    if (r.e instanceof S.SchemeError) { const c = new S.SchemeError('thread-died', `Thread ${t.name}: ${S.errorMessage(r.e)}`, [t]); c.payload = r.e; throw c; }
    throw new S.SchemeError('thread-died', `Thread ${t.name}: ${r.e && r.e.message ? r.e.message : String(r.e)}`, [t]);
  });
  /* A future of the worker pool (src/pool.ts: thread-run, future, parallel-map ...) is a thenable; the thread waits
     for it as for a promise. A timeout leaves the job running: future-cancel stops it. */
  const isFuture = (x: SchemeValue) => { const P = (globalThis as { EdPool?: { Future: new () => object } }).EdPool; return !!P && x instanceof P.Future; };
  blocking('future-wait', 'future [timeout]', 'Wait for FUTURE to settle and return its value; its failure is signalled here; TIMEOUT seconds give the timeout condition (the job goes on running).', function* ([f, to]) {
    if (!isFuture(f)) throw S.typeErr('future', f, 'future-wait');
    const TIMEOUT = {};
    /* then runs here, inside the thread's step: a future queued on the main thread (no pool) runs now. */
    let p: Promise<unknown> = new Promise((res, rej) => { (f as PromiseLike<unknown>).then(res, rej); });
    if (to !== undefined && to !== false) p = Promise.race([p, sleep(secs(to, 'future-wait') * 1000).then(() => TIMEOUT)]);
    const r = yield new S.Block(p, S.write(f));
    if (r === TIMEOUT) throw new S.SchemeError('timeout', `future-wait: ${S.write(f)} did not settle in time`, [f]);
    return r;
  });
  blocking('thread-yield', '', 'Let other threads and waiting edits run; a blocking point (R4.41).', function* () { return yield new S.Block(Promise.resolve(S.UNSPEC), 'thread-yield'); });
  const sleepG = (who: string) => function* ([s]: SchemeValue[]): SchemeGen { yield new S.Block(sleep(secs(s, who) * 1000), `${who} ${s}`); return S.UNSPEC; };
  blocking('thread-sleep!', 'seconds', 'Suspend the thread for SECONDS.', sleepG('thread-sleep!'));
  blocking('sleep-for', 'seconds', 'Suspend the thread for SECONDS (a blocking point).', sleepG('sleep-for'));
  blocking('sit-for', 'seconds', 'Suspend the thread for SECONDS; #t.', function* ([s]) { yield new S.Block(sleep(secs(s, 'sit-for') * 1000), `sit-for ${s}`); return true; });
  /* Mutexes and mailboxes (R4.40). */
  /* A wait queue entry is {wake}; the waiter leaves the queue when it stops waiting for any reason (the timeout,
     an interrupt, a kill), so a stale entry never swallows the wake meant for a live waiter. A waiter that was
     woken but saw its timeout first passes the wake on. */
  const wakeOne = (q: Waiter[]) => { const w = q.shift(); if (w) w.wake!(true); };
  function* awaitTurn(q: Waiter[], to: SchemeValue, who: string, what: string): SchemeGen {
    const w: Waiter = { wake: null };
    let p = new Promise(r => { w.wake = r; });
    q.push(w);
    if (to !== undefined && to !== false) p = Promise.race([p, sleep(secs(to, who) * 1000).then(() => 'timeout')]);
    let r: SchemeValue;
    try { r = yield new S.Block(p, what); }
    finally {
      const i = q.indexOf(w);
      if (i >= 0) q.splice(i, 1);
      else if (r !== true) wakeOne(q);   // woken while leaving (timeout or interrupt): hand the wake to the next waiter
    }
    return r;
  }
  class Mutex { declare name: string | null; declare owner: Thread | null; declare waiters: Waiter[]; constructor(nm?: string | null) { this.name = nm || null; this.owner = null; this.waiters = []; } __print() { return `#<mutex${this.name ? ' ' + this.name : ''}>`; } }
  class Mailbox { declare name: string | null; declare items: SchemeValue[]; declare waiters: Waiter[]; constructor(nm?: string | null) { this.name = nm || null; this.items = []; this.waiters = []; } __print() { return `#<mailbox${this.name ? ' ' + this.name : ''}>`; } }
  D('make-mutex', '[name]', 'A mutex.', ([nm]) => new Mutex(nm === undefined || nm === false ? null : String(nm)));
  D('mutex?', 'x', '#t if X is a mutex.', ([x]) => x instanceof Mutex);
  D('mutex-owner', 'mutex', 'The thread holding MUTEX, or #f.', ([m]) => { if (!(m instanceof Mutex)) throw S.typeErr('mutex', m, 'mutex-owner'); return m.owner || false; });
  blocking('mutex-lock!', 'mutex [timeout]', 'Take MUTEX, waiting while another thread holds it; #t, or #f after TIMEOUT seconds.', function* ([m, to]) {
    if (!(m instanceof Mutex)) throw S.typeErr('mutex', m, 'mutex-lock!');
    const me = cur();
    if (m.owner === me) throw new S.SchemeError('error', 'mutex-lock!: the thread holds the mutex already', [m]);
    while (m.owner) {
      if ((yield* awaitTurn(m.waiters, to, 'mutex-lock!', 'mutex ' + (m.name || ''))) === 'timeout') return false;
    }
    m.owner = me; if (me) me.owned.add(m); return true;
  });
  D('mutex-unlock!', 'mutex', 'Release MUTEX and wake one waiter.', ([m]) => {
    if (!(m instanceof Mutex)) throw S.typeErr('mutex', m, 'mutex-unlock!');
    if (m.owner) m.owner.owned.delete(m);
    m.owner = null; wakeOne(m.waiters); return S.UNSPEC;
  });
  D('make-mailbox', '[name]', 'A mailbox: a queue of values between threads.', ([nm]) => new Mailbox(nm === undefined || nm === false ? null : String(nm)));
  D('mailbox?', 'x', '#t if X is a mailbox.', ([x]) => x instanceof Mailbox);
  D('mailbox-send!', 'mailbox value', 'Put VALUE in MAILBOX and wake a receiver.', ([mb, v]) => { if (!(mb instanceof Mailbox)) throw S.typeErr('mailbox', mb, 'mailbox-send!'); mb.items.push(v); wakeOne(mb.waiters); return S.UNSPEC; });
  D('mailbox-empty?', 'mailbox', '#t if MAILBOX holds nothing.', ([mb]) => { if (!(mb instanceof Mailbox)) throw S.typeErr('mailbox', mb, 'mailbox-empty?'); return !mb.items.length; });
  blocking('mailbox-receive!', 'mailbox [timeout [default]]', 'The next value of MAILBOX, waiting for one; after TIMEOUT seconds DEFAULT (or the timeout condition).', function* ([mb, to, dflt]) {
    if (!(mb instanceof Mailbox)) throw S.typeErr('mailbox', mb, 'mailbox-receive!');
    while (!mb.items.length) {
      if ((yield* awaitTurn(mb.waiters, to, 'mailbox-receive!', 'mailbox ' + (mb.name || ''))) === 'timeout') { if (dflt !== undefined) return dflt; throw new S.SchemeError('timeout', 'mailbox-receive!: nothing arrived in time', [mb]); }
    }
    return mb.items.shift();
  });
  /* (%with-timeout secs thunk): THUNK's value, or the timeout condition signalled in the thread when SECS pass first. */
  blocking('%with-timeout', 'seconds thunk', 'Call THUNK; signal timeout in this thread if SECONDS pass first (with-timeout expands into this).', function* ([s, f]) {
    const t = cur(), ms = secs(s, 'with-timeout') * 1000;
    const cond = new S.SchemeError('timeout', `Timed out after ${s} s`, [s]);
    let fired = false;
    let h: NodeJS.Timeout | undefined;
    after(ms, () => { fired = true; if (t && t.alive) t.interrupt(cond); }, x => { h = x; });
    try { return yield* S.applyG(f, []); } finally { clearTimeout(h); }
  });
  /* Blocking from JS: a module's generator primitive yields (S.Block promise). This helper is for Scheme code. */
  blocking('%block-on', 'promise', 'Wait for a JS promise (for primitives written in Scheme over JS objects).', function* ([p]) { return yield new S.Block(p, 'a promise'); });

  /* Timers (R4.46): each firing is a background thread. */
  const timeArg = (x: SchemeValue, who: string): number => {
    if (typeof x === 'number') return Math.max(0, x) * 1000;
    if (typeof x === 'string') {
      let m = /^\s*(\d+(?:\.\d+)?)\s*(sec|secs|second|seconds|min|mins|minute|minutes|hour|hours|hr)?\s*$/.exec(x);
      if (m) return Number(m[1]) * (/^min/.test(m[2] || '') ? 60000 : /^(hour|hr)/.test(m[2] || '') ? 3600000 : 1000);
      m = /^\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*$/.exec(x);
      if (m) { const d = new Date(); const at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), +m[1], +m[2], +(m[3] || 0)); let ms = (at as unknown as number) - (d as unknown as number); if (ms < 0) ms += 86400000; return ms; }
    }
    throw new S.SchemeError('wrong-type-argument', `${who}: a time is a number of seconds or a string like "5 min" or "14:30"`, [x]);
  };
  const timerFn = (f: SchemeValue, who: string) => { if (typeof f !== 'function' && !(f instanceof S.Sym)) throw S.typeErr('procedure', f, who); return f; };
  D('run-at-time', 'time repeat function . args', 'Call FUNCTION at TIME (seconds from now, or "N sec", "N min", "HH:MM"), then every REPEAT seconds; a timer.', ([at, rep, f, ...a]) => sched.makeTimer(timerFn(f, 'run-at-time'), a, { at: timeArg(at, 'run-at-time'), repeat: typeof rep === 'number' && rep > 0 ? rep : null, label: S.write(f) }));
  D('run-with-timer', 'secs repeat function . args', 'Call FUNCTION after SECS seconds, then every REPEAT seconds; a timer. Each call runs as a background thread.', ([s, rep, f, ...a]) => sched.makeTimer(timerFn(f, 'run-with-timer'), a, { at: secs(s, 'run-with-timer') * 1000, repeat: typeof rep === 'number' && rep > 0 ? rep : null, label: S.write(f) }));
  D('run-with-idle-timer', 'secs repeat function . args', 'Call FUNCTION once no client has sent input for SECS seconds; with REPEAT true, once per idle period.', ([s, rep, f, ...a]) => sched.makeTimer(timerFn(f, 'run-with-idle-timer'), a, { at: secs(s, 'run-with-idle-timer'), repeat: S.truthy(rep), idle: true, label: S.write(f) }));
  D('cancel-timer', 'timer', 'Stop TIMER.', ([t]) => sched.cancelTimer(t));
  D('timer-list', '', 'The pending timers.', () => S.listOf([...sched.timers.values()].map(tm => ({ __print: () => `#<timer ${tm.label}>`, id: tm.id, timer: tm }))));
  D('timerp', 'x', '#t if X is a timer.', ([x]) => !!(x && x.timer));

  /* Minibuffer input from a server command goes to the calling frame as ask (R4.29). */
  const askStr = (kind: string) => function* ([prompt, init, ...rest]: SchemeValue[]): SchemeGen {
    let table: SchemeValue;
    if (kind === 'completing') { table = init; init = rest[2]; }
    const t = cur();
    const tab = table === undefined ? undefined : table instanceof Map ? [...table.keys()].map(k => String(k)) : S.arr(table).map((x: SchemeValue) => x instanceof S.Pair ? (x.car instanceof S.Sym ? x.car.name : String(x.car)) : x instanceof S.Sym ? x.name : String(x));
    const v = yield* sched.askG(t, kind, S.str(prompt, 'read'), typeof init === 'string' ? init : undefined, tab);
    return v === null ? false : v;
  };
  blocking('read-string', 'prompt [initial]', 'Read a string in the calling frame\'s minibuffer (ask).', askStr('string'));
  blocking('read-from-minibuffer', 'prompt [initial]', 'Read a string in the calling frame\'s minibuffer (ask).', askStr('string'));
  blocking('completing-read', 'prompt table [predicate require initial]', 'Read a choice among TABLE in the calling frame\'s minibuffer (ask).', askStr('completing'));
  blocking('read-number', 'prompt [default]', 'Read a number in the calling frame\'s minibuffer (ask).', function* ([prompt, d]) {
    const v = yield* sched.askG(cur(), 'number', S.str(prompt, 'read-number'), d === undefined || d === false ? undefined : String(d));
    const n = Number(v); if (v === '' || v === null || isNaN(n)) throw new S.SchemeError('error', 'Please enter a number.', []); return n;
  });
  const yn = (kind: string) => function* ([prompt]: SchemeValue[]): SchemeGen { const v = yield* sched.askG(cur(), kind, S.str(prompt, kind)); return v === true || v === 'y' || v === 'yes'; };
  blocking('y-or-n-p', 'prompt', 'Ask y or n in the calling frame (ask); #t for yes.', yn('y-or-n'));
  blocking('yes-or-no-p', 'prompt', 'Ask for yes or no in the calling frame (ask); #t for yes.', yn('yes-or-no'));
  blocking('read-char', '[prompt]', 'Read one character in the calling frame (ask).', function* ([prompt]) { const v = yield* sched.askG(cur(), 'char', prompt === undefined ? '' : S.str(prompt, 'read-char')); return typeof v === 'string' && v.length ? S.mkchar(v.codePointAt(0)) : false; });
  blocking('read-key', '[prompt]', 'Read one key in the calling frame (ask).', function* ([prompt]) { return yield* sched.askG(cur(), 'char', prompt === undefined ? '' : S.str(prompt, 'read-key')); });
  /* call-interactively on the server reads through ask. */
  const ci = L.fnOrNull(S.intern('call-interactively'));
  if (ci) ci.gen = function* ([c]: SchemeValue[]): SchemeGen { return yield* sched.callInteractivelyG(L.toFn(c)); };

  /* Introspection of the scheduler for list-threads and the inspector. */
  D('%thread-info', 'thread', 'An alist describing THREAD.', ([t]) => jsonToScheme(S, thr(t, '%thread-info').info()));
  server.defineCommand('thread-list', () => ({ value: [...sched.threads.values()].map(t => t.info()) }));
  server.defineCommand('thread-kill', (client, args) => {
    const t = sched.threads.get(Number(args[0]));
    if (!t) throw new ProtoError('bad_request', `no thread ${args[0]}`);
    const error = controlError(t, client);
    if (error) throw new ProtoError('bad_request', error);
    return { value: t.kill() };
  });

  L.evalText(fs.readFileSync(SCM_FILE, 'utf8'));
}

export async function shutdown(server: Server): Promise<void> { if (server.threads) server.threads.shutdown(); }
