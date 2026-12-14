/* Editor jobs own lifetimes, not execution: the producer supplies a pool task or asynchronous I/O. */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L;
const { D, intern, signal } = L;
const HISTORY_MS = 60_000, HISTORY_LIMIT = 32, OUTPUT_LIMIT = 64 << 10;
const running = new Map<number, EdJob<unknown> & { workFinished?: Promise<void> }>(), finished: EdJob<unknown>[] = [];
// Ordered indexes allow a page to restart at a surviving job after a catalogue change.
// The private running registry is never used as a report cursor.
class Listed {
  head?: EdJob<unknown>;
  tail?: EdJob<unknown>;
  readonly links = new Map<number, { job: EdJob<unknown>; before?: EdJob<unknown>; after?: EdJob<unknown> }>();
  add(job: EdJob<unknown>) {
    if (this.tail) this.links.get(this.tail.id)!.after = job;
    else this.head = job;
    this.links.set(job.id, { job, before: this.tail });
    this.tail = job;
  }
  delete(job: EdJob<unknown>) {
    const { before, after } = this.links.get(job.id)!;
    if (before) this.links.get(before.id)!.after = after; else this.head = after;
    if (after) this.links.get(after.id)!.before = before; else this.tail = before;
    this.links.delete(job.id);
  }
}
const visibleRunning = new Listed(), visibleMirrors = new Listed();
const listeners = new Set<() => void>(), cleaning = new Set<Promise<void>>();
const mirrors = new WeakMap<EdJobPeer, Map<number, RemoteJob>>();
const announced = new WeakSet<object>();
let lastID = 0, jobsRevision = 0, closing: Promise<void> | null = null;
let expiry: (number & { unref?: () => void }) | undefined, expiryAt = Infinity;
const objectError = (e: unknown): e is object => (typeof e === 'object' && e !== null) || typeof e === 'function';
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
const cancelError = () => new L.SchemeError('job-cancelled', 'Job cancelled', []);
function projectKey(path: string) {
  const file = Ed.hooks.remoteFiles?.isPath(path) ? path : Ed.host.files?.resolve(path) ?? path;
  return file.replace(/[/\\]+$/, '') || '/';
}
const singleLine = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, ' ');
function publish(catalogue = true) {
  if (catalogue) { jobsRevision++; wakeReports(); }
  for (const fn of listeners) try { fn(); } catch (e) { Ed.reportError(e); }
}
function prune(now: number) {
  while (finished.length && (finished.length > HISTORY_LIMIT || finished[0].finishedAt! + HISTORY_MS <= now)) finished.shift();
  const deadline = finished.length ? finished[0].finishedAt! + HISTORY_MS : Infinity;
  if (deadline === expiryAt) return;
  clearTimeout(expiry); expiry = undefined; expiryAt = deadline;
  if (deadline === Infinity) return;
  expiry = setTimeout(expire, Math.ceil(deadline - now));
  expiry.unref?.();
}
function expire() {
  expiry = undefined; expiryAt = Infinity;
  const before = finished.length;
  prune(performance.now());
  if (finished.length !== before) publish();
}
function fraction(n: number | undefined) { return Number.isFinite(n) ? Math.max(0, Math.min(n!, 1)) : undefined; }
function count(n: number | undefined) { return Number.isFinite(n) ? Math.max(0, Math.floor(n!)) : undefined; }
function invokeCancel(fn: () => void | PromiseLike<void>) {
  try {
    const result = fn();
    if (result) {
      const task = Promise.resolve(result).catch(e => { console.error(e); });
      cleaning.add(task);
      void task.then(() => cleaning.delete(task));
    }
  } catch (e) { console.error(e); }
}

class Job<T> implements EdJob<T> {
  readonly id = ++lastID;
  readonly startedAt = performance.now();
  readonly name: string;
  readonly owner: EdJobOwner;
  readonly kind: EdJobKind;
  readonly foreground: boolean;
  readonly listed: boolean;
  placeholder?: EdJobPlaceholder;
  readonly promise: Promise<T>;
  finishedAt: number | null = null;
  state: EdJobState = 'running';
  progress: EdJobProgress | null = null;
  output = '';
  error: unknown;
  result: T | undefined;
  workFinished: Promise<void> | undefined;
  private committingNow = false;
  get committing() { return this.state === 'running' && this.committingNow; }
  private readonly resolve: (v: T) => void;
  private readonly reject: (e: unknown) => void;
  private cancellation: (() => void | PromiseLike<void>)[] = [];
  private readonly revision?: number;
  private readonly quiet: boolean;

  constructor(o: EdJobOptions) {
    this.name = o.name;
    this.owner = o.owner ?? null;
    this.kind = o.kind ?? 'work';
    this.foreground = o.foreground ?? false;
    this.placeholder = o.placeholder;
    this.revision = o.revision;
    this.listed = !o.private;
    this.quiet = !this.listed || !!o.quiet;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    this.promise = promise; this.resolve = resolve; this.reject = reject;
    // A producer can fire and forget: failures are visible here even without a consumer.
    void this.promise.catch(() => {});
  }
  private stale() {
    const b = this.owner;
    return !this.committingNow && b instanceof Ed.Buffer && (!E.buffers.includes(b) || (this.revision !== undefined && this.revision !== b.ver));
  }
  launch(work: (ctx: EdJobContext) => T | PromiseLike<T>) {
    const job = this;
    const ctx: EdJobContext = {
      get cancelled() { return job.state === 'cancelled'; },
      throwIfCancelled() { if (job.stale()) job.cancel(); if (job.state === 'cancelled') throw job.error; },
      onCancel(fn) {
        if (job.state === 'running') job.cancellation.push(fn);
        else if (job.state === 'cancelled') invokeCancel(fn);
      },
      beginCommit() {
        ctx.throwIfCancelled();
        if (job.state !== 'running' || job.committingNow) throw new Error('Cannot start a second job commit');
        job.committingNow = true;
        return () => { job.committingNow = false; };
      },
      progress(value) {
        if (job.state !== 'running') return;
        const next = { fraction: fraction(value.fraction), count: count(value.count), total: count(value.total), message: value.message && singleLine(value.message).slice(0, 160) };
        const old = job.progress;
        if (old?.fraction === next.fraction && old?.count === next.count && old?.total === next.total && old?.message === next.message) return;
        job.progress = next;
        if (job.listed) publish();
      },
      setPlaceholder(mark) {
        if (job.state !== 'running') return;
        job.placeholder = mark;
        if (job.listed) publish();
      },
      write(text) {
        if (job.state !== 'running' || !text) return;
        job.output = (job.output + text.slice(-OUTPUT_LIMIT)).slice(-OUTPUT_LIMIT);
        if (job.listed) publish(false); // Output is observable, but no jobs row contains it.
      },
    };
    this.workFinished = Promise.resolve().then(async () => {
      if (this.state !== 'running') return;
      try {
        ctx.throwIfCancelled();
        const value = await work(ctx);
        ctx.throwIfCancelled();
        if (this.state !== 'running') return;
        this.result = value;
        this.resolve(value);
        this.settle('done');
      } catch (e) {
        if (this.state !== 'running') return;
        if (this.stale() || (!this.committingNow && L.isQuit(e))) { this.cancel(); return; }
        this.error = objectError(e) ? e : new Error(String(e));
        this.reject(this.error);
        if (!this.quiet) {
          announced.add(this.error as object);
          Ed.message(`Job failed: ${singleLine(this.name)}: ${singleLine(errorText(this.error))}`);
          Ed.scheduleRender();
        }
        this.settle('failed');
      } finally { this.workFinished = undefined; }
    });
  }
  cancel() {
    if (this.state !== 'running' || this.committingNow) return;
    const callbacks = this.cancellation;
    this.error = cancelError();
    this.reject(this.error);
    this.settle('cancelled');
    for (const fn of callbacks) invokeCancel(fn);
  }
  private settle(state: EdJobState) {
    this.state = state;
    this.finishedAt = performance.now();
    this.cancellation = [];
    running.delete(this.id);
    if (!this.listed) return;
    visibleRunning.delete(this);
    finished.push(this);
    prune(this.finishedAt);
    publish();
  }
  __print() { return `#<job ${this.id} ${this.state}>`; }
}

/* A frame displays the daemon's job state; it never starts, retries or re-owns the work. */
class RemoteJob implements EdJob<undefined> {
  readonly id = ++lastID;
  readonly startedAt: number;
  finishedAt: number | null = null;
  readonly output = '';
  readonly result = undefined;
  private reply = Promise.withResolvers<undefined>();
  readonly promise = this.reply.promise;
  private row: EdJobWire;
  readonly peer: EdJobPeer;
  error: Error | undefined;
  constructor(row: EdJobWire, peer: EdJobPeer) {
    this.row = row;
    this.peer = peer;
    this.startedAt = performance.now() - row.elapsed;
    void this.promise.catch(() => {});
    this.update(row);
  }
  get name() { return this.row.name; }
  get state() { return this.row.state; }
  get kind() { return this.row.kind; }
  get foreground() { return this.row.foreground; }
  get progress() { return this.row.progress; }
  get owner() {
    const o = this.row.owner;
    return typeof o === 'object' && o ? this.peer.buffer(o.buffer) ?? null : o;
  }
  get reportOwner() { return reportOwner(this.row.owner); }
  get placeholder(): EdJobPlaceholder | undefined {
    const p = this.row.placeholder, buffer = p && this.peer.buffer(p.buffer);
    if (!p || !buffer) return undefined;
    return { buffer, position: () => buffer.sver === p.ver && !buffer.inflight && !buffer.queue?.length ? p.pos : -1 };
  }
  corresponds(row: EdJobWire) {
    const old = this.row, a = old.owner, b = row.owner;
    // A file move changes its buffer id, not its incarnation. Without that
    // proof from an older peer, only accept the original buffer id.
    return old.name === row.name && old.kind === row.kind && old.foreground === row.foreground &&
      (old.state === 'running' || old.state === row.state) &&
      (a === b || (a !== null && b !== null && typeof a === 'object' && typeof b === 'object' &&
        a.incarnation === b.incarnation && (a.buffer === b.buffer || typeof a.incarnation === 'string' && a.incarnation.length > 0)));
  }
  update(row: EdJobWire) {
    this.row = row;
    if (row.state === 'running' || this.finishedAt !== null) return;
    this.finishedAt = this.startedAt + row.elapsed;
    if (row.state === 'done') this.reply.resolve(undefined);
    else {
      this.error = row.state === 'cancelled' ? cancelError() : new Error(row.error ?? 'edwind job failed');
      this.reply.reject(this.error);
    }
  }
  detach() { if (this.state === 'running') this.update({ ...this.row, state: 'cancelled', elapsed: performance.now() - this.startedAt }); }
  private check() {
    if (mirrors.get(this.peer)?.get(this.row.id) !== this) return signal('user-error', 'This edwind job is no longer available');
  }
  cancel() {
    this.check();
    if (this.state === 'running') void this.peer.request('cancel', this.row.id).catch(Ed.reportError);
  }
  async readOutput() {
    this.check();
    const output = await this.peer.request('output', this.row.id);
    this.check();
    return typeof output === 'string' ? output.slice(-OUTPUT_LIMIT) : '';
  }
  __print() { return `#<job ${this.id} ${this.state} edwind>`; }
}

const validWire = (row: EdJobWire) => Number.isSafeInteger(row.id) && typeof row.name === 'string' && Number.isFinite(row.elapsed);
function syncPeer(rows: readonly EdJobWire[], peer: EdJobPeer, retired: readonly EdJobWire[] = []) {
  let mirrored = mirrors.get(peer);
  if (!mirrored) {
    if (!rows.length) return;
    mirrors.set(peer, mirrored = new Map());
  }
  const visible = new Set<number>();
  for (const row of rows) {
    if (!validWire(row)) continue;
    visible.add(row.id);
    const view = mirrored.get(row.id);
    if (view?.corresponds(row)) view.update(row);
    else {
      if (view) { view.detach(); visibleMirrors.delete(view); }
      const next = new RemoteJob(row, peer);
      mirrored.set(row.id, next); visibleMirrors.add(next);
    }
  }
  for (const row of retired) {
    if (row.state === 'running' || !validWire(row) || visible.has(row.id)) continue;
    const view = mirrored.get(row.id);
    if (view?.corresponds(row)) view.update(row);
  }
  // The wire snapshot is capped. Omission alone cannot settle an active handle.
  for (const [id, view] of mirrored) {
    if (view.state !== 'running' && !visible.has(id)) { mirrored.delete(id); visibleMirrors.delete(view); }
  }
  publish();
}
function disconnectPeer(peer: EdJobPeer) {
  const mirrored = mirrors.get(peer);
  if (!mirrored) return;
  mirrors.delete(peer);
  for (const view of mirrored.values()) { view.detach(); visibleMirrors.delete(view); }
  if (mirrored.size) publish();
}

const jobs: EdJobs = {
  start<T>(options: EdJobOptions, work: (ctx: EdJobContext) => T | PromiseLike<T>) {
    const job = new Job<T>(options);
    running.set(job.id, job);
    if (job.listed) visibleRunning.add(job);
    if (closing) job.cancel();
    else { job.launch(work); if (job.listed) publish(); }
    return job;
  },
  list(limit = Infinity) {
    const result: EdJob<unknown>[] = [];
    for (let j = firstJob(); j && result.length < limit; j = nextJob(j)) result.push(j);
    return result;
  },
  listed: listedJob,
  subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  wait<T>(job: EdJob<T>) {
    const value = job.promise.catch(e => {
      if (job.state === 'cancelled') return L.quit(true);
      throw e;
    });
    return job.state === 'running' ? jobs.waitFor(value) : value;
  },
  waitFor<T>(value: Promise<T>, onQuit?: () => void) {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const owner = Ed.frameContext();
    const quit = () => {
      remove();
      try { onQuit?.(); } catch (e) { /* The request may have already settled. */ }
      reject(new L.SchemeError('quit', 'Quit', []));
      return true;
    };
    const remove = Ed.onForegroundQuit(quit, owner);
    if (Ed.takeQueuedQuit(owner)) quit();
    void value.then(v => { remove(); resolve(v); }, e => { remove(); reject(e); });
    return promise;
  },
  syncPeer,
  disconnectPeer,
  reported: e => objectError(e) && announced.has(e),
  cancelOwner(owner) {
    const key = typeof owner === 'string' ? projectKey(owner) : owner;
    for (const job of running.values()) {
      if (key === job.owner || (typeof key === 'string' && typeof job.owner === 'string' && key === projectKey(job.owner))) job.cancel();
    }
  },
  get closing() { return closing !== null; },
  shutdown(timeout = 500) {
    if (closing) return closing;
    // Set the gate before invoking hooks: none may start new work during shutdown.
    const { promise, resolve } = Promise.withResolvers<void>();
    closing = promise;
    Ed.viewStreams?.shutdown();
    const pending = [...running.values()];
    const work = pending.map(job => job.workFinished);
    for (const job of pending) job.cancel();
    if (!work.length && !cleaning.size) { resolve(); return closing; }
    const timer = setTimeout(resolve, timeout);
    void Promise.allSettled([...work, ...cleaning]).then(() => { clearTimeout(timer); resolve(); });
    return closing;
  },
};
Ed.jobs = jobs;

const reportLabel = (s: string) => singleLine(s.slice(0, 96).replace(/[\uD800-\uDBFF]$/, ''));
function reportOwner(o: EdJobOwner | EdJobWire['owner']) {
  return typeof o === 'string' ? ['project', reportLabel(o)] : o ? ['buffer', reportLabel(o.name)] : ['editor', false];
}
function firstJob() { return visibleRunning.head ?? visibleMirrors.head ?? finished.at(-1); }
function listedJob(id: number) {
  return visibleRunning.links.get(id)?.job ?? visibleMirrors.links.get(id)?.job ?? finished.find(j => j.id === id);
}
function nextJob(j: EdJob<unknown>) {
  const a = visibleRunning.links.get(j.id);
  if (a) return a.after ?? visibleMirrors.head ?? finished.at(-1);
  const b = visibleMirrors.links.get(j.id);
  if (b) return b.after ?? finished.at(-1);
  return finished[finished.indexOf(j) - 1]; // at most HISTORY_LIMIT entries
}
const frame = () => E.frame ?? E.implicit;
class JobsSource implements EdViewSource {
  readonly revision = jobsRevision;
  readonly now = performance.now();
  receipts?: WeakMap<EdViewRow, EdJob<unknown>>;
  readonly owner: EdViewOwner;
  readonly origin = E.current;
  readonly window = E.sel;
  readonly tab = frame().tab;
  readonly prior = currentReport();
  readonly version = this.prior?.version;
  private next?: EdJob<unknown>;
  constructor(owner: EdViewOwner, anchor?: number) {
    this.owner = owner;
    this.next = (anchor && listedJob(anchor)) || firstJob();
  }
  valid() { return jobsRevision === this.revision; }
  async read(limit: number, ms: number) {
    const end = performance.now() + ms, rows: EdViewRow[] = [];
    for (let i = 0; this.next && i < limit && rows.length < 16; i++) {
      const j = this.next; this.next = nextJob(j);
      if (!(this.owner instanceof Ed.Buffer) || j.owner === this.owner) {
        const p = j.progress, remote = j instanceof RemoteJob;
        const row: EdViewRow = [j.id, this.revision, [reportLabel(j.name), j.state, j.kind, remote ? j.reportOwner : reportOwner(j.owner),
          remote, j.foreground, Math.round((j.finishedAt ?? this.now) - j.startedAt),
          p ? [p.fraction ?? false, p.count ?? false, p.total ?? false, p.message ? reportLabel(p.message) : false] : false]];
        this.receipts?.set(row, j); rows.push(row);
      }
      if (performance.now() >= end) break;
    }
    return { rows, done: !this.next };
  }
  token?: SchemeValue;
  close() {
    this.next = undefined;
    if (this.prior && this.token && this.prior.reading === this.token) {
      this.prior.reading = undefined;
      if (this.prior.dirty) wake(this.prior);
    }
  }
}
Ed.jobsView = (spec, owner) => {
  const anchor = spec[1];
  if (spec[0] !== intern('jobs') || spec.length > 2 || (spec.length === 2 &&
      (owner instanceof Ed.Buffer || anchor !== false && (typeof anchor !== 'number' || !Number.isSafeInteger(anchor) || anchor < 1))))
    return signal('user-error', 'Expected #(jobs) or a frame jobs page anchor');
  if (owner instanceof Ed.Buffer ? owner !== E.current : owner !== frame()) return signal('user-error', 'Expected current buffer or selected frame');
  return new JobsSource(owner, typeof anchor === 'number' ? anchor : undefined);
};

/* A Scheme job is a cancellable worker future with the editor lifetime and progress policy above. */
function schemeJob(x: SchemeValue): Job<SchemeValue> | RemoteJob {
  if (!(x instanceof Job) && !(x instanceof RemoteJob)) return signal('wrong-type-argument', 'expected a job', x);
  return x as Job<SchemeValue> | RemoteJob;
}
D('start-job', 'NAME THUNK [OWNER KIND]', 'Run THUNK in a Scheme worker. OWNER defaults to the current buffer; pass #f for the editor or a project root string. Report progress with thread-report: a fraction, a string or #(count total message).', ([name, fn, owner = E.current, kind = intern('work')]: SchemeValue[]) => {
  if (globalThis.EdCursors?.replaying()) return signal('user-error', 'Use a single cursor or a command marked multiple-cursors once to start a job');
  const k = (kind as SchemeSym)?.name ?? String(kind);
  if (k !== 'work' && k !== 'network' && k !== 'ai' && k !== 'tangle') return signal('wrong-type-argument', 'expected a job kind', kind);
  const buffer = owner instanceof Ed.Buffer ? owner as EdBuffer : null;
  if (owner !== false && typeof owner !== 'string' && !buffer) return signal('wrong-type-argument', 'expected a job owner', owner);
  const thunk = L.S.proc(fn, 'start-job');
  return jobs.start({ name: L.S.str(name), owner: typeof owner === 'string' ? owner : buffer, kind: k,
    revision: buffer?.ver }, ctx => EdPool.runSchemeJob(thunk, ctx));
});
D('job?', 'OBJECT', 'Whether OBJECT is a background job.', ([x]: SchemeValue[]) => x instanceof Job || x instanceof RemoteJob);
D('job-id', 'JOB', 'JOB’s numeric identifier.', ([x]: SchemeValue[]) => schemeJob(x).id);
D('job-status', 'JOB', 'Running, done, failed or cancelled.', ([x]: SchemeValue[]) => intern(schemeJob(x).state));
D('job-cancel!', 'JOB', 'Cancel JOB, without waiting for its cleanup.', ([x]: SchemeValue[]) => { schemeJob(x).cancel(); return L.UNSPEC; });
D('job-wait', 'JOB', 'Wait for JOB’s result. C-g interrupts only this wait, not JOB.', ([x]: SchemeValue[]) => jobs.wait(schemeJob(x)));
D('job-result', 'JOB [DEFAULT]', 'JOB’s result if it finished, otherwise DEFAULT (#f). Never waits.', ([x, fallback = false]: SchemeValue[]) => { const job = schemeJob(x); return job.state === 'done' ? job.result : fallback; });
D('job-error', 'JOB', 'JOB’s error message or #f.', ([x]: SchemeValue[]) => { const job = schemeJob(x); return job.state === 'failed' ? errorText(job.error) : false; });
D('job-progress', 'JOB', 'JOB’s progress as #(fraction count total message), or #f; unknown fields are #f.', ([x]: SchemeValue[]) => { const p = schemeJob(x).progress; return p ? [p.fraction ?? false, p.count ?? false, p.total ?? false, p.message ?? false] : false; });
D('job-output', 'JOB', 'JOB’s captured output. On a connected frame this may fetch it from edwind.', ([x]: SchemeValue[]) => {
  const job = schemeJob(x); return job instanceof RemoteJob ? job.readOutput() : job.output;
});
D('background-jobs', '', 'List the active and recently finished editor jobs.', () => L.listOf([...jobs.list()]));

/* Publication, not the public row id (or a writable buffer local), binds a
   displayed line to its job. A copied buffer or another frame cannot act on it. */
interface Report {
  frame: EdFrameState; buffer: EdBuffer; version: number; revision: number;
  slots: EdJob<unknown>[]; queued?: boolean; dirty?: boolean; elapsed?: boolean; timer?: number; reading?: SchemeValue;
}
const reports = new WeakMap<EdFrameState, WeakRef<Report>>();
const byBuffer = new WeakMap<EdBuffer, Report>();
const watching = new Set<WeakRef<Report>>();
function currentReport() {
  const r = reports.get(frame())?.deref();
  return r && Ed.bufferLive(r.buffer) ? r : undefined;
}
function privateBuffer(b: EdBuffer) {
  return Ed.bufferLive(b) && !b.file && !b.shared && !b.excerpt && !b.excerptList && !b.restriction;
}
function newBuffer(name: string) {
  let label = name, n = 1;
  while (Ed.getBuffer(label)) label = `${name}<${++n}>`;
  const b = Ed.getBufferCreate(label);
  if (b.ver || !privateBuffer(b)) return signal('user-error', 'The report buffer was repurposed during creation');
  return b;
}
function checked(r: Report | undefined): Report {
  if (!r || r !== currentReport() || !privateBuffer(r.buffer) || r.buffer.mode !== 'jobs-mode' ||
      r.buffer.ver !== r.version || !r.buffer.readOnly) return signal('user-error', 'Not the unchanged jobs report of this frame');
  return r;
}
function writeText(b: EdBuffer, text: string) {
  if (b.text === text) return;
  const saved = E.inhibitModHooks;
  E.inhibitModHooks = true;
  try { b.text = text; } finally { E.inhibitModHooks = saved; }
  b.modified = false; Ed.clearUndo(b); Ed.clearEditLog(b); Ed.scheduleRender();
}
D('%jobs-report', '', 'Return this frame’s published buffer, if live.', () => currentReport()?.buffer ?? false);
D('%jobs-check!', '', 'Check the selected window and report before an explicit command.', () => {
  const r = checked(currentReport());
  if (r.buffer !== E.current || E.sel?.buffer !== E.current) return signal('user-error', 'Not in this jobs report');
  return r.buffer;
});
D('%jobs-current?', 'BUFFER', 'Is this the unchanged report of the current catalogue?', ([b]: SchemeValue[]) => {
  const r = currentReport();
  return !!r && b === r.buffer && r.revision === jobsRevision && r.version === r.buffer.ver;
});
D('%jobs-bind-stream!', 'STREAM', 'Begin staging new rows for this frame’s jobs report and tie its lifetime to the report.', ([s]: SchemeValue[]) => {
  const src = Ed.viewStreams.check(s);
  if (!(src instanceof JobsSource) || src.owner !== frame() || src.prior !== currentReport()) return signal('user-error', 'Expected a frame jobs stream');
  if (src.prior) {
    const r = checked(src.prior);
    Ed.viewStreams.tie(s, r.buffer);
    const old = r.reading;
    r.reading = src.token = s;
    if (old && old !== s) Ed.viewStreams.release(old);
  }
  src.receipts = new WeakMap();
  return false;
});
D('%jobs-listed?', 'STREAM ID', 'Whether the public anchor still exists in this frame jobs snapshot.', ([s, id]: SchemeValue[]) => {
  const src = Ed.viewStreams.check(s);
  return src instanceof JobsSource && src.owner === frame() && typeof id === 'number' && !!listedJob(id);
});
const boundedLine = (s: SchemeValue): s is string => typeof s === 'string' && s.length <= 1024 && s === singleLine(s);
D('%jobs-publish!', 'STREAM ROWS HEADER LINES SHOW?', 'Install one bounded, checked page with its immutable line identities.', ([s, rows, header, lines, show]: SchemeValue[]) => {
  const src = Ed.viewStreams.check(s);
  if (!(src instanceof JobsSource) || !src.receipts || src.owner !== frame() || src.prior !== currentReport() || src.version !== src.prior?.version)
    return signal('user-error', 'Jobs report changed while reading');
  if (show ? E.current !== src.origin || E.sel !== src.window || frame().tab !== src.tab :
      !src.prior || !Ed.windowList().some(w => w.buffer === src.prior!.buffer)) return signal('user-error', 'Jobs report window changed');
  if (show && E.sel?.dedicated && E.sel.buffer !== src.prior?.buffer) return signal('dedicated-window', 'Cannot rebind a dedicated window');
  if (!Array.isArray(rows) || rows.length > 16 || !Array.isArray(lines) || rows.length !== lines.length ||
      !boundedLine(header) || !lines.every(boundedLine))
    return signal('user-error', 'Expected one bounded jobs line per row');
  const slots = rows.map((row, i) => {
    if (!Array.isArray(row)) return signal('user-error', 'Not an issued job row');
    const j = src.receipts!.get(row as EdViewRow);
    if (!j || row[0] !== j.id || row[1] !== src.revision) return signal('user-error', 'Not an issued job row');
    // Both the formatted string and the row's data vector went through Scheme.
    // Only the receipt identifies the job whose name and id this line may show.
    if (!lines[i].startsWith(`${j.id}  ${reportLabel(j.name)}  [`)) return signal('user-error', 'Job label does not match the issued row');
    return j;
  });
  const r: Report = src.prior ? checked(src.prior) : { frame: frame(), buffer: newBuffer('*Jobs*'), version: 0, revision: 0, slots: [] };
  if (!src.valid()) return signal('stale-view-stream', 'Jobs changed while publishing');
  writeText(r.buffer, `${header}\n\n${lines.join('\n')}${lines.length ? '\n' : ''}`);
  if (!src.prior) { r.buffer.mode = 'jobs-mode'; r.buffer.evilState = 'motion'; r.buffer.readOnly = true; }
  // Elapsed/progress updates leave a pending explicit read attached to the
  // same selection. A different page, tampered report or retired job does not.
  if (slots.length !== r.slots.length || slots.some((j, i) => j !== r.slots[i])) r.slots = slots;
  r.version = r.buffer.ver; r.revision = src.revision;
  if (!src.prior) {
    const ref = new WeakRef(r);
    reports.set(frame(), ref); byBuffer.set(r.buffer, r); watching.add(ref);
  }
  return r.buffer;
});
function liveReport(r: Report) { return Ed.bufferLive(r.buffer) && (r.frame === E.implicit || Ed.frameLive(r.frame)); }
function wake(r: Report, elapsed = false) {
  if (!liveReport(r)) return;
  r.dirty = true; r.elapsed ||= elapsed;
  if (r.queued || r.reading) return;
  r.queued = true;
  void Promise.resolve().then(async () => {
    if (r.reading) return;
    r.dirty = false;
    if (!liveReport(r) || r.version !== r.buffer.ver) return;
    const tick = !!r.elapsed; r.elapsed = false;
    await Ed.withCommandFrame(r.frame, () => Ed.callWithEditorIO(intern('jobs--changed'), [r.buffer, tick], 'background'));
  }).catch(e => {
    if (liveReport(r)) Ed.withCommandFrame(r.frame, () => Ed.reportError(e));
  }).finally(() => {
    r.queued = false;
    if (r.dirty && !r.reading) wake(r);
  });
}
function wakeReports() {
  for (const ref of watching) {
    const r = ref.deref();
    if (!r || !liveReport(r)) watching.delete(ref); else wake(r);
  }
}
D('%jobs-wake!', 'BUFFER', 'Deliver a coalesced catalogue or timer notification to its original frame.', ([b]: SchemeValue[]) => {
  const r = b instanceof Ed.Buffer && byBuffer.get(b);
  if (r) wake(r);
  return false;
});
D('%jobs-alarm!', 'BUFFER SECONDS', 'Replace the report’s elapsed-time wakeup; #f disarms it.', ([b, seconds]: SchemeValue[]) => {
  const r = checked(currentReport());
  if (r.buffer !== b || seconds !== false && (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 60))
    return signal('user-error', 'Expected the jobs report and a bounded timer interval');
  clearTimeout(r.timer);
  r.timer = seconds === false ? undefined : setTimeout(() => wake(r, true), (seconds as number) * 1000);
  return false;
});
class Selection {
  readonly report = checked(currentReport());
  readonly window = E.sel;
  readonly slots = this.report.slots;
  readonly tab = frame().tab;
  readonly job: EdJob<unknown>;
  readonly state: EdJobState;
  constructor() {
    const b = this.report.buffer;
    if (E.current !== b || E.sel?.buffer !== b) signal('user-error', 'Not in this jobs report');
    this.job = this.slots[Ed.lineNoB(b, b.pt) - 3];
    if (!this.job) signal('user-error', 'No job at point');
    this.state = this.job.state;
    this.check();
  }
  check() {
    const r = checked(this.report), b = r.buffer;
    if (r.slots !== this.slots || frame().tab !== this.tab || E.sel !== this.window || E.current !== b ||
        this.job.state !== this.state || this.job !== r.slots[Ed.lineNoB(b, b.pt) - 3] || listedJob(this.job.id) !== this.job)
      return signal('user-error', 'No current job at point');
    return this.job;
  }
  __print() { return '#<selected-job-row>'; }
}
D('%jobs-selection', '', 'Pin the genuine line at point for an explicit jobs command.', () => new Selection());
function selection(pin: SchemeValue) {
  if (!(pin instanceof Selection)) return signal('user-error', 'Expected an explicit jobs selection');
  return pin.check();
}
D('%jobs-cancel!', 'SELECTION', 'Cancel the still-selected job, unless it has committed.', ([pin]: SchemeValue[]) => {
  const j = selection(pin);
  if (j.committing) return false;
  j.cancel(); return true;
});
Ed.blockingEditorPrimitive('%jobs-output', 'SELECTION', 'Fetch only the bounded output of the still-selected job.', async ([pin]) => {
  const j = selection(pin), owner = frame();
  L.S.threadState!.viewFrame = owner;
  const text = j instanceof RemoteJob ? await j.readOutput() : j.output || (typeof j.result === 'string' ? j.result.slice(-OUTPUT_LIMIT) : '');
  Ed.withCommandFrame(owner, () => selection(pin));
  return [reportLabel(j.name), j.state, text, j.error ? errorText(j.error).slice(0, OUTPUT_LIMIT) : false];
});
const outputs = new WeakMap<EdJob<unknown>, WeakMap<EdFrameState, { b: EdBuffer; ver: number }>>();
D('%jobs-output-publish!', 'SELECTION TEXT', 'Publish to the private output buffer only while the original line is still selected.', ([pin, text]: SchemeValue[]) => {
  const j = selection(pin);
  if (typeof text !== 'string' || text.length > 2 * OUTPUT_LIMIT + 256) return signal('user-error', 'Job output too long');
  let pages = outputs.get(j);
  if (!pages) outputs.set(j, pages = new WeakMap());
  const old = pages.get(frame());
  if (E.sel?.dedicated) return signal('dedicated-window', 'Cannot rebind a dedicated window');
  const b = old && Ed.bufferLive(old.b) ? old.b : newBuffer(`*Job ${j.id}*`);
  if (!privateBuffer(b) || old?.b === b && (old.ver !== b.ver || !b.readOnly || b.mode !== 'special-mode'))
    return signal('user-error', 'The job output buffer changed');
  selection(pin);
  writeText(b, text); b.readOnly = true; b.mode = 'special-mode'; b.evilState = 'motion'; b.pt = 0;
  pages.set(frame(), { b, ver: b.ver });
  return b;
});
})();
