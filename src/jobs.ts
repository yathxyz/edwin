/* Editor jobs own lifetimes, not execution: the producer supplies a pool task or asynchronous I/O. */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L;
const { D, CMD, intern, signal } = L;
const HISTORY_MS = 60_000, HISTORY_LIMIT = 32, OUTPUT_LIMIT = 64 << 10;
const running = new Map<number, EdJob<unknown> & { workFinished?: Promise<void> }>(), finished: EdJob<unknown>[] = [];
// A public cursor must not reveal private work through skipped slots or page counts.
const visibleRunning = new Set<EdJob<unknown>>();
const listeners = new Set<() => void>(), cleaning = new Set<Promise<void>>();
const mirrored = new Map<number, RemoteJob>();
const announced = new WeakSet<object>();
let lastID = 0, jobsRevision = 0, closing: Promise<void> | null = null;
let expiry: (number & { unref?: () => void }) | undefined, expiryAt = Infinity;
const objectError = (e: unknown): e is object => (typeof e === 'object' && e !== null) || typeof e === 'function';
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
const cancelError = () => new L.SchemeError('job-cancelled', 'Job cancelled', []);
const waiters = new Set<() => void>();
function projectKey(path: string) {
  const file = Ed.hooks.remoteFiles?.isPath(path) ? path : Ed.host.files?.resolve(path) ?? path;
  return file.replace(/[/\\]+$/, '') || '/';
}
const feed = Ed.feedKey;
Ed.feedKey = (k, deviceInput, frame) => {
  if (k !== 'C-g' || !waiters.size) { feed(k, deviceInput, frame); return; }
  for (const quit of waiters) quit();
};
const singleLine = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ');
function publish() {
  jobsRevision++;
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
        if (job.listed) publish();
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
  get ownerLabel() {
    const o = this.row.owner;
    return typeof o === 'string' ? `project ${o} on edwind` : o ? `buffer ${o.name} on edwind` : 'edwind';
  }
  get reportOwner() { return reportOwner(this.row.owner); }
  get placeholder(): EdJobPlaceholder | undefined {
    const p = this.row.placeholder, buffer = p && this.peer.buffer(p.buffer);
    if (!p || !buffer) return undefined;
    return { buffer, position: () => buffer.sver === p.ver && !buffer.inflight && !buffer.queue?.length ? p.pos : -1 };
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
  cancel() {
    if (this.state !== 'running') return;
    void this.peer.request('cancel', this.row.id).catch(Ed.reportError);
  }
  async readOutput() {
    const output = await this.peer.request('output', this.row.id);
    return typeof output === 'string' ? output : '';
  }
  __print() { return `#<job ${this.id} ${this.state} edwind>`; }
}

const validWire = (row: EdJobWire) => Number.isSafeInteger(row.id) && typeof row.name === 'string' && Number.isFinite(row.elapsed);
function syncPeer(rows: readonly EdJobWire[], peer: EdJobPeer, retired: readonly EdJobWire[] = []) {
  if (!rows.length && !mirrored.size) return;
  const visible = new Set<number>();
  for (const row of rows) {
    if (!validWire(row)) continue;
    visible.add(row.id);
    const view = mirrored.get(row.id);
    if (view) view.update(row);
    else mirrored.set(row.id, new RemoteJob(row, peer));
  }
  for (const row of retired) {
    if (row.state === 'running' || !validWire(row) || visible.has(row.id)) continue;
    mirrored.get(row.id)?.update(row);
  }
  // The wire snapshot is capped. Omission alone cannot settle an active handle.
  for (const [id, view] of mirrored) {
    if (view.state !== 'running' && !visible.has(id)) mirrored.delete(id);
  }
  publish();
}
function disconnectPeer(peer: EdJobPeer) {
  let changed = false;
  for (const [id, view] of mirrored) {
    if (view.peer !== peer) continue;
    view.detach();
    mirrored.delete(id);
    changed = true;
  }
  if (changed) publish();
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
  list() { return Array.from(candidates()); },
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
    const quit = () => {
      waiters.delete(quit);
      try { onQuit?.(); } catch (e) { /* The request may have already settled. */ }
      reject(new L.SchemeError('quit', 'Quit', []));
    };
    waiters.add(quit);
    if (Ed.takeQueuedQuit()) quit();
    void value.then(v => { waiters.delete(quit); resolve(v); }, e => { waiters.delete(quit); reject(e); });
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
function* candidates() {
  yield* visibleRunning;
  yield* mirrored.values();
  for (let i = finished.length - 1; i >= 0; i--) yield finished[i];
}
Ed.jobsView = (spec, owner) => {
  if (spec.length !== 1 || spec[0] !== intern('jobs')) return signal('user-error', 'Expected #(jobs)');
  const buffer = owner instanceof Ed.Buffer ? owner : null;
  if (buffer ? buffer !== E.current : owner !== (E.frame || E.implicit)) return signal('user-error', 'Expected current buffer or selected frame');
  const revision = jobsRevision, now = performance.now(), it = candidates();
  return {
    valid: () => jobsRevision === revision,
    async read(limit, ms) {
      const end = performance.now() + ms, rows: EdViewRow[] = [];
      // 16 bounded labels/owner/progress tuples stay inside the byte cap even for wide text.
      for (let i = 0; i < limit && rows.length < 16; i++) {
        const n = it.next();
        if (n.done) return { rows, done: true };
        const j = n.value;
        if (!buffer || j.owner === buffer) {
          const p = j.progress, remote = j instanceof RemoteJob;
          rows.push([j.id, revision, [reportLabel(j.name), j.state, j.kind, remote ? j.reportOwner : reportOwner(j.owner),
            remote, j.foreground, Math.round((j.finishedAt ?? now) - j.startedAt),
            p ? [p.fraction ?? false, p.count ?? false, p.total ?? false, p.message ? reportLabel(p.message) : false] : false]]);
        }
        if (performance.now() >= end) break;
      }
      return { rows, done: false };
    },
    close() { it.return(undefined); },
  };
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

/* The jobs buffer preserves the job under point, even if rows above it disappear. */
const MODE = 'jobs-mode', LIST = '*Jobs*';
let jobBuffer: EdBuffer | null = null, rows: EdJob<unknown>[] = [], rendered = '';
let tick: number | undefined, queued = false;
const elapsed = (ms: number) => ms < 60_000 ? (ms / 1000).toFixed(1) + 's' : Math.floor(ms / 60_000) + 'm';
function progressText(p: EdJobProgress | null) {
  if (!p) return '';
  const value = p.count !== undefined ? `${p.count}${p.total === undefined ? '' : '/' + p.total}`
    : p.fraction !== undefined ? Math.round(p.fraction * 100) + '%' : '';
  return [value, p.message].filter(Boolean).join(' ');
}
function ownerText(owner: EdJobOwner) {
  return owner === null ? 'editor' : typeof owner === 'string' ? `project ${owner}` : `buffer ${owner.name}`;
}
function refresh(force = false) {
  clearTimeout(tick); tick = undefined;
  const b = jobBuffer;
  if (!b || !E.buffers.includes(b)) return;
  const windows = E.frames.flatMap(f => Ed.leaves(Ed.displayRoot(f))).filter(w => w.buffer === b);
  if (!force && !windows.length) return;
  const now = performance.now(), fresh = jobs.list();
  const text = 'Jobs — c cancel, RET show output, q close\n\n' + fresh.map(job =>
    `${job.id}  ${singleLine(job.name)}  [${singleLine(job instanceof RemoteJob ? job.ownerLabel : ownerText(job.owner))}]  ${job.state}  ${elapsed((job.finishedAt ?? now) - job.startedAt)}  ${progressText(job.progress)}`.trimEnd()
  ).join('\n') + '\n';
  if (text !== rendered || b.text !== text) {
    const marks = [b.pt, ...windows.map(w => w.pt)].map(p => { const n = Ed.lineNoB(b, p); return { n, id: rows[n - 3]?.id }; });
    b.text = text; b.modified = false;
    Ed.clearUndo(b); Ed.clearEditLog(b);
    const positions = marks.map(({ n, id }) => {
      const i = id === undefined ? -1 : fresh.findIndex(j => j.id === id);
      return Ed.lineStartB(b, i < 0 ? Math.min(n, Ed.lineCountB(b)) : i + 3);
    });
    b.pt = positions[0];
    windows.forEach((w, i) => { w.pt = positions[i + 1]; });
    rendered = text;
    Ed.scheduleRender();
  }
  rows = [...fresh];
  if (windows.length && fresh.some(job => job.state === 'running')) tick = setTimeout(refresh, 1000);
}
jobs.subscribe(() => {
  if (!jobBuffer || queued) return;
  queued = true;
  void Promise.resolve().then(() => { queued = false; refresh(); });
});
function atPoint() {
  if (E.current !== jobBuffer || !jobBuffer) return signal('user-error', 'Not in the jobs buffer');
  const job = rows[Ed.lineNoB(jobBuffer, jobBuffer.pt) - 3];
  if (!job) return signal('user-error', 'No job at point');
  return job;
}
CMD('list-jobs', '', '', 'Show running and recently finished background jobs.', () => {
  const b = Ed.getBufferCreate(LIST);
  if (jobBuffer !== b) { jobBuffer = b; rows = []; rendered = ''; b.mode = MODE; b.evilState = 'motion'; b.readOnly = true; }
  Ed.setWindowBuffer(b);
  refresh(true);
  if (b.pt === 0 && rows.length) b.pt = Ed.lineStartB(b, 3);
  return b;
});
CMD('jobs-cancel-at-point', '', '', 'Cancel the job on this line.', () => {
  const job = atPoint();
  if (job.committing) Ed.message('Commit already authorized; waiting for the outcome');
  else job.cancel();
  refresh(true);
  return false;
});
CMD('jobs-show-output', '', '', 'Show the output, error or textual result of the job on this line.', () => {
  const j = atPoint(), b = Ed.getBufferCreate(`*Job ${j.id}*`);
  const fill = (text: string) => {
    b.text = `${singleLine(j.name)} (${j.state})\n\n${text}${j.error ? (text ? '\n\n' : '') + errorText(j.error) : ''}`;
    b.modified = false; Ed.clearUndo(b); Ed.clearEditLog(b);
  };
  fill(j.output || (typeof j.result === 'string' ? j.result : ''));
  if (j instanceof RemoteJob) void j.readOutput().then(text => {
    if (E.buffers.includes(b)) { fill(text); Ed.scheduleRender(); }
  }, Ed.reportError);
  b.pt = 0; b.mode = 'special-mode'; b.evilState = 'motion'; b.readOnly = true;
  Ed.setWindowBuffer(b);
  return b;
});
CMD('jobs-quit', '', '', 'Close the jobs list.', () => L.call('kill-buffer', [E.current]));
const map = new Ed.Keymap(MODE + '-map');
Ed.modeParents.set(MODE, 'special-mode'); Ed.MODE_NAMES[MODE] = 'Jobs';
L.set(MODE + '-map', map); E.aux.set(MODE + ':motion', map); E.aux.set(MODE + ':normal', map);
for (const [key, cmd] of [['c', 'jobs-cancel-at-point'], ['RET', 'jobs-show-output'], ['q', 'jobs-quit']]) Ed.defineKey(map, key, intern(cmd));
})();
