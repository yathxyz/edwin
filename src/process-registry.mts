// Process objects, callbacks, waits and Scheme surface. A transport owns only launch and I/O.
import type { Lisp, Ed as Edwin, EdBuffer, SchemeValue } from '../server/main.mts';
import type { SchemeGen } from '../server/threads.mts';

export interface ExitInfo { code?: number | null; signal?: number | null; reason?: string }
export type ProcessStatus = 'starting' | 'run' | 'exit' | 'signal' | 'failed' | 'deleted';
/* Null COMMAND is an interactive shell. WHO names the originating primitive in errors. */
export interface SpawnOptions {
  name: string; command: string | null; shell?: string | null; cwd?: string | null; env?: Record<string, string> | null;
  cols: number; rows: number; buffer?: EdBuffer | null; filter?: SchemeValue | null; sentinel?: SchemeValue | null;
  noquery?: boolean; who: string;
}
export interface ProcessInit extends Omit<SpawnOptions, 'shell'> { sid: string; argv: string[]; shell: string }
const DEFAULT_COLS = 120, DEFAULT_ROWS = 40, ENV_MAX = 32;
export const LIST_BUFFER = '*Process List*';
export const LIST_BUFFER_ID = 'name:' + LIST_BUFFER;

/* Terminal output as plain text (R4.44): CSI, OSC (BEL or ST terminated), DCS and other escape sequences
   are removed, as are the other C0 controls except tab and newline; CRLF becomes LF and a bare CR is
   dropped (children may write to a terminal). */
const ANSI_RE = /\x1b\[[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1bP[^\x1b]*(?:\x1b\\)?|\x1b[ -\/]*[0-~]?|[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g;
export function stripAnsi(text: unknown): string {
  return String(text).replace(ANSI_RE, '').replace(/\r\n/g, '\n').replace(/\r/g, '');
}

/* Emacs's sentinel event string for an exit (code, signal, reason). */
export function exitEvent(code: number | null | undefined, signal: number | null | undefined, reason: string | null | undefined): string {
  if (reason === 'spawn_failed') return 'failed\n';
  if (reason === 'hub_restart') return 'exited abnormally with code 255 (hub restart)\n';
  if (signal !== null && signal !== undefined) return signal === 2 ? 'interrupt\n' : signal === 15 ? 'terminated\n' : signal === 1 ? 'hangup\n' : 'killed\n';
  if (code === 0) return 'finished\n';
  return `exited abnormally with code ${code === null || code === undefined ? '?' : code}\n`;
}

export class Process {
  declare name: string; declare sid: string; declare command: string | null; declare argv: string[]; declare shell: string;
  declare cwd: string | null; declare env: Record<string, string> | null; declare cols: number; declare rows: number;
  declare buffer: EdBuffer | null; declare mark: SchemeValue | null; // an Edwin marker (src)
  declare filter: SchemeValue | null; declare sentinel: SchemeValue | null; declare plist: Map<string, SchemeValue>; declare queryOnExit: boolean;
  declare pid: number | null;
  declare status: ProcessStatus;
  declare exitCode: number | null; declare exitSignal: number | null; declare exitReason: string | null; declare alive: boolean; declare exited: boolean;
  unseen = 0;
  readonly queue: QueueItem[] = [];
  callback: ProcessCallback | null = null;
  declare deleted: boolean;
  readonly exit = Promise.withResolvers<void>();
  readonly callbacksDone = Promise.withResolvers<void>();
  constructor(o: ProcessInit) {
    this.name = o.name; this.sid = o.sid; this.command = o.command; this.argv = o.argv; this.shell = o.shell; this.cwd = o.cwd || null; this.env = o.env || null;
    this.cols = o.cols; this.rows = o.rows; this.buffer = null; this.mark = null;
    this.filter = o.filter || null; this.sentinel = o.sentinel || null; this.plist = new Map(); this.queryOnExit = !o.noquery;
    this.pid = null;
    this.status = 'starting';                             // starting | run | exit | signal | failed | deleted
    this.exitCode = null; this.exitSignal = null; this.exitReason = null; this.alive = false; this.exited = false;
    this.deleted = false;
    if (o.buffer) this.setBuffer(o.buffer);
  }
  setBuffer(b: EdBuffer | null): void {
    if (this.mark) this.mark.release();
    this.buffer = b || null;
    this.mark = b ? b.marker(b.rope.length, 'after') : null;
  }
  __print(): string { return `#<process ${this.name}>`; }
  toString(): string { return this.__print(); }
  get __type(): string { return 'process'; }
}

interface QueueItem { kind: 'out' | 'exit'; job: (self: ProcessRegistry) => SchemeGen }
interface OutWaiter { procs: Process[]; resolve: (v: boolean) => void }
interface ProcessCallback { done: Promise<unknown>; kill(): unknown }
export interface ProcessScheduler {
  readonly current: ProcessCallback | null;
  spawn(body: () => SchemeGen, options: { kind: 'background'; name: string; debugOnError: false; buffer: EdBuffer | null }): ProcessCallback;
  holdCurrent?(callback: ProcessCallback): void;
}

export abstract class ProcessRegistry<P extends Process = Process> {
  readonly byId = new Map<string, P>();
  private outWaiters: OutWaiter[] = [];
  private readonly callbackProcesses = new Set<Process>();
  readonly L: Lisp;
  readonly S: Lisp['S'];
  readonly Ed: Edwin;
  readonly E: SchemeValue;
  readonly threads: ProcessScheduler;
  constructor(L: Lisp, Ed: Edwin, threads: ProcessScheduler) {
    this.L = L; this.S = L.S; this.Ed = Ed; this.E = Ed.E; this.threads = threads;
  }

  all(): P[] { return [...this.byId.values()]; }
  byName(nm: string): P | null { for (const p of this.byId.values()) if (p.name === nm) return p; return null; }
  byBuffer(b: EdBuffer): P | null { for (const p of this.byId.values()) if (p.buffer === b) return p; return null; }

  abstract scheduleList(): void;

  deliver(p: Process, d: string | undefined): void {
    if (!d || p.exited) return;
    if (p.filter) this.enqueue(p, 'out', function* (self: ProcessRegistry): SchemeGen { yield* self.S.applyG(p.filter, [p, d]); });
    else if (p.buffer) this.enqueue(p, 'out', function* (self: ProcessRegistry): SchemeGen { self.insertAtMark(p, d); });
    else this.wakeOut(p);
  }
  finish(p: Process, ex: ExitInfo): void {
    if (p.exited) return;
    p.exited = true; p.alive = false; p.exitCode = ex.code === undefined ? null : ex.code; p.exitSignal = ex.signal === undefined ? null : ex.signal; p.exitReason = ex.reason || 'exited';
    p.status = ex.reason === 'spawn_failed' ? 'failed' : p.exitSignal !== null ? 'signal' : 'exit';
    p.exit.resolve();
    const event = exitEvent(p.exitCode, p.exitSignal, p.exitReason);
    if (p.sentinel) this.enqueue(p, 'exit', function* (self: ProcessRegistry): SchemeGen { yield* self.S.applyG(p.sentinel, [p, event]); });
    else if (p.buffer) this.enqueue(p, 'exit', function* (self: ProcessRegistry): SchemeGen { self.insertAtMark(p, `\nProcess ${p.name} ${event}`); });
    this.settleCallbacks(p);
    this.scheduleList();
  }

  /* ---------- the per-process queue of callback threads ---------- */
  protected abstract ownerDead(p: Process): boolean;
  stopDeadCallbacks(): void {
    for (const p of this.callbackProcesses) if (this.ownerDead(p)) this.discardCallbacks(p);
  }
  protected discardCallbacks(p: Process): void {
    p.queue.length = 0;
    const t = p.callback;
    p.callback = null;
    t?.kill();
    this.settleCallbacks(p);
  }
  private settleCallbacks(p: Process): void {
    if (p.callback || p.queue.length) return;
    this.callbackProcesses.delete(p);
    if (!p.exited) return;
    p.callbacksDone.resolve();
    for (const w of this.outWaiters) {
      if (w.procs.includes(p) && w.procs.every(q => q.exited && !q.callback && !q.queue.length)) w.resolve(false);
    }
  }
  enqueue(p: Process, kind: QueueItem['kind'], job: QueueItem['job']): void {
    p.queue.push({ kind, job });
    this.pump(p);
  }
  private pump(p: Process): void {
    if (!p.queue.length) return;
    if (this.ownerDead(p)) { this.discardCallbacks(p); return; }
    if (p.callback) return;
    const { kind, job } = p.queue.shift()!;
    const self = this;
    const t = p.callback = this.threads.spawn(function* () { return yield* job(self); }, { kind: 'background', name: `process ${p.name}`, debugOnError: false, buffer: p.buffer && this.E.buffers.includes(p.buffer) ? p.buffer : null });
    this.callbackProcesses.add(p);
    const next = () => {
      if (p.callback !== t) return; // the owner died while this callback was active
      p.callback = null;
      if (kind === 'out') this.wakeOut(p);
      this.pump(p);
      this.settleCallbacks(p);
    };
    void t.done.then(next, next);
  }
  /* Output in the process buffer at the process mark (an after marker, so it advances); point follows as
     Edwin's point does for any insertion at it. No read-only check, as Emacs binds inhibit-read-only. */
  insertAtMark(p: Process, text: string): void {
    const b = p.buffer;
    if (!b || !this.E.buffers.includes(b) || !text) return;
    if (!p.mark || p.mark.buffer !== b || p.mark.pos === null) p.setBuffer(b);
    const pos = Math.min(p.mark.pos, b.rope.length);
    const saved = this.E.current;
    this.E.current = b;
    const t = this.threads.current; if (t) this.threads.holdCurrent?.(t);
    try { this.Ed.editText(b, pos, 0, text); b.modified = true; }
    finally { this.E.current = saved; }
  }
  private wakeOut(p: Process): void {
    p.unseen++;
    for (const w of this.outWaiters) {
      if (!w.procs.includes(p)) continue;
      for (const q of w.procs) q.unseen = 0;
      w.resolve(true);
    }
  }
  *waitForOutput(procs: Process[], timeout: number | null): SchemeGen {
    if (procs.some(q => q.unseen > 0)) { for (const q of procs) q.unseen = 0; return true; }
    if (!procs.some(q => !q.exited || q.callback || q.queue.length)) return false;
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const waiter = { procs, resolve };
    this.outWaiters.push(waiter);
    const timer = timeout === null ? undefined : setTimeout(() => resolve(false), timeout * 1000);
    try { return yield new this.S.Block(promise, 'process output'); }
    finally {
      clearTimeout(timer);
      const i = this.outWaiters.indexOf(waiter);
      if (i >= 0) this.outWaiters.splice(i, 1);
    }
  }
  statusOf(p: Process): ProcessStatus { return p.status; }
  exitStatusOf(p: Process): number { return p.exitSignal ?? p.exitCode ?? 0; }
  live(p: Process): boolean { return !p.exited && !p.deleted && this.statusOf(p) === 'run'; }

  protected extraRows(): string[][] { return []; }
  render(): string {
    const rows = [['Process', 'PID', 'Status', 'Buffer', 'Shell', 'Session', 'Command']];
    for (const p of this.byId.values()) {
      const st = this.statusOf(p); const ex = p.exited ? this.exitStatusOf(p) : null;
      rows.push([p.name, p.pid === null ? '--' : String(p.pid), st === 'run' ? 'run' : ex === null ? st : `${st} ${ex}`, p.buffer && this.E.buffers.includes(p.buffer) ? p.buffer.name : '(none)', p.shell, p.sid, p.command === null ? `(${p.shell})` : p.command]);
    }
    rows.push(...this.extraRows());
    const widths = rows[0].map((_, i) => Math.max(...rows.map(r => (i === rows[0].length - 1 ? 0 : [...r[i]].length))));
    const line = (r: string[]) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]))).join('  ').trimEnd();
    return rows.map(line).join('\n') + '\n';
  }
  shutdown(): void {
    for (const w of this.outWaiters) w.resolve(false);
    this.outWaiters = [];
  }
}

interface ProcessHost<P extends Process> {
  where?: 'server';
  cwd(dir: string | null, who: string): string | null;
  start(opts: SpawnOptions): P | Promise<P>;
  send(p: P, text: string, who: string): void;
  kill(p: P, who: string): Promise<void>;
  refreshList(): string | Promise<string>;
  summary(p: P): SchemeValue;
}

export function installProcessPrimitives<P extends Process>(P: ProcessRegistry<P>, host: ProcessHost<P>) {
  const { L, S, Ed, E } = P;
  const D = (nm: string, args: string, doc: string, fn: (args: SchemeValue[]) => SchemeValue, gen?: (args: SchemeValue[]) => SchemeGen) => { const f = L.D(nm, args, doc, fn); if (host.where) f.where = host.where; if (gen) f.gen = gen; return f; };
  const blocking = (nm: string, args: string, doc: string, gen: (args: SchemeValue[]) => SchemeGen) => D(nm, args, doc, () => { throw new S.SchemeError('cannot-block', `${nm}: cannot wait here`, []); }, gen);
  const isKw = (x: SchemeValue): boolean => x instanceof S.Sym && x.name.length > 1 && x.name[0] === ':';
  /* Keyword arguments as an object of raw Scheme values. */
  const kw = (args: SchemeValue[], who: string): Record<string, SchemeValue> => {
    const o: Record<string, SchemeValue> = Object.create(null);
    for (let i = 0; i < args.length; i += 2) {
      if (!isKw(args[i])) throw new S.SchemeError('wrong-type-argument', `${who}: expected a keyword, got ${S.write(args[i])}`, [args[i]]);
      if (i + 1 >= args.length) throw new S.SchemeError('wrong-number-of-arguments', `${who}: ${args[i].name} needs a value`, []);
      o[args[i].name.slice(1)] = args[i + 1];
    }
    return o;
  };
  const proc = (x: SchemeValue, who: string): P => { if (!(x instanceof Process)) throw S.typeErr('process', x, who); return x as P; };
  const absent = (x: SchemeValue): boolean => x === undefined || x === false;
  const optStr = (x: SchemeValue, k: string, who: string): string | null => { if (absent(x)) return null; if (typeof x !== 'string') throw S.typeErr('string', x, `${who} ${k}`); return x; };
  const optProc = (x: SchemeValue, k: string, who: string): SchemeValue | null => { if (absent(x)) return null; if (typeof x !== 'function') throw S.typeErr('procedure', x, `${who} ${k}`); return x; };
  const bufferArg = (x: SchemeValue, who: string): EdBuffer | null => {
    if (absent(x)) return null;
    if (x === true) return E.current;
    if (x instanceof Ed.Buffer) return x;
    if (typeof x === 'string') return Ed.getBufferCreate(x);
    throw S.typeErr('buffer, buffer name or #t', x, `${who} :buffer`);
  };
  const envArg = (x: SchemeValue, who: string): Record<string, string> | null => {
    if (absent(x)) return null;
    const out: Record<string, string> = Object.create(null);
    const put = (k: SchemeValue, v: SchemeValue) => { out[k instanceof S.Sym ? k.name : String(k)] = String(v); };
    if (x instanceof Map) for (const [k, v] of x) put(k, v);
    else for (const e of S.arr(x)) { if (e instanceof S.Pair) put(e.car, e.cdr); else if (typeof e === 'string' && e.includes('=')) { const i = e.indexOf('='); put(e.slice(0, i), e.slice(i + 1)); } else throw new S.SchemeError('wrong-type-argument', `${who} :env: an alist of names to values`, [e]); }
    if (Object.keys(out).length > ENV_MAX) throw new S.SchemeError('error', `${who} :env: at most ${ENV_MAX} entries`, []);
    return out;
  };
  const sizeArg = (x: SchemeValue, who: string): [number, number] => {
    if (absent(x)) return [DEFAULT_COLS, DEFAULT_ROWS];
    let cols: SchemeValue, rows: SchemeValue;
    if (x instanceof S.Pair) { cols = x.car; rows = x.cdr instanceof S.Pair ? x.cdr.car : x.cdr; }
    else if (Array.isArray(x)) [cols, rows] = x;
    else throw S.typeErr('(cols . rows)', x, `${who} :size`);
    return [S.int(cols, who), S.int(rows, who)];
  };
  /* Options common to make-process, call-process and shell-run. */
  const spawnOpts = (o: Record<string, SchemeValue>, who: string) => {
    const [cols, rows] = sizeArg(o.size, who);
    return { shell: optStr(o.shell, ':shell', who), cwd: host.cwd(optStr(o.cwd, ':cwd', who), who), env: envArg(o.env, who), cols, rows, who };
  };
  const secs = (x: SchemeValue, who: string): number => {
    const n = S.num(x, who);
    if (!Number.isFinite(n) || n < 0) throw new S.SchemeError('range-error', `${who}: seconds must be finite and non-negative`, [x]);
    return n;
  };
  const startOpts = (args: SchemeValue[]) => {
    const who = 'make-process', o = kw(args, who);
    const command = optStr(o.command, ':command', who);
    if (command === null) throw new S.SchemeError('error', `${who}: :command is required`, []);
    const nm = optStr(o.name, ':name', who) || command.split(/\s+/)[0] || 'process';
    return { ...spawnOpts(o, who), name: nm, command, buffer: bufferArg(o.buffer, who), filter: optProc(o.filter, ':filter', who), sentinel: optProc(o.sentinel, ':sentinel', who), noquery: S.truthy(o.noquery) && o.noquery !== undefined };
  };
  D('make-process', '&rest :name :command :shell :cwd :env :size :buffer :filter :sentinel :noquery',
    'Start COMMAND (a string in SHELL syntax) in a PTY and return the process.', args => {
      if (host.where) throw new S.SchemeError('cannot-block', 'make-process: cannot wait here', []);
      return host.start(startOpts(args));
    }, function* (args) {
      const value = host.start(startOpts(args));
      return value instanceof Promise ? yield new S.Block(value, 'process startup') : value;
    });
  D('process?', 'x', '#t if X is a process.', ([x]) => x instanceof Process);
  L.alias('processp', 'process?');
  D('process-list', '', 'Every process of this image (R9.22).', () => S.listOf(P.all()));
  D('get-process', 'name', 'The process named NAME, or #f.', ([n]) => (n instanceof Process ? n : P.byName(S.str(n, 'get-process')) || false));
  D('get-buffer-process', 'buffer', 'The process whose buffer is BUFFER, or #f.', ([b]) => P.byBuffer(Ed.toBuffer(b)) || false);
  D('process-name', 'process', 'The name of PROCESS.', ([p]) => proc(p, 'process-name').name);
  D('process-id', 'process', 'The pid of PROCESS, or #f.', ([p]) => { const q = proc(p, 'process-id'); return q.pid === null ? false : q.pid; });
  D('process-sid', 'process', 'The session id of PROCESS.', ([p]) => proc(p, 'process-sid').sid);
  D('process-command', 'process', 'The argv the host ran: (shell "-c" command), or (shell) for an interactive shell.', ([p]) => S.listOf(proc(p, 'process-command').argv));
  D('process-shell', 'process', 'The shell PROCESS runs in.', ([p]) => proc(p, 'process-shell').shell);
  D('process-cwd', 'process', 'The working directory PROCESS started in, or #f.', ([p]) => proc(p, 'process-cwd').cwd || false);
  D('process-buffer', 'process', 'The buffer of PROCESS, or #f.', ([p]) => { const b = proc(p, 'process-buffer').buffer; return b && E.buffers.includes(b) ? b : false; });
  D('set-process-buffer', 'process buffer', 'Send the output of PROCESS to BUFFER (#f for none); the process mark moves to its end.', ([p, b]) => { proc(p, 'set-process-buffer').setBuffer(bufferArg(b, 'set-process-buffer')); return b; });
  D('process-mark', 'process', 'The marker where output of PROCESS is inserted.', ([p]) => { const q = proc(p, 'process-mark'); if (!q.mark) q.mark = new Ed.Marker(null, null, 'after'); return q.mark; });
  D('process-filter', 'process', 'The filter of PROCESS, or #f.', ([p]) => proc(p, 'process-filter').filter || false);
  D('set-process-filter', 'process filter', 'Call FILTER with (process string) for each chunk of output, on a background thread; #f inserts into the buffer again.', ([p, f]) => { proc(p, 'set-process-filter').filter = optProc(f, 'filter', 'set-process-filter'); return f; });
  D('process-sentinel', 'process', 'The sentinel of PROCESS, or #f.', ([p]) => proc(p, 'process-sentinel').sentinel || false);
  D('set-process-sentinel', 'process sentinel', 'Call SENTINEL with (process event) when PROCESS exits, on a background thread.', ([p, f]) => { proc(p, 'set-process-sentinel').sentinel = optProc(f, 'sentinel', 'set-process-sentinel'); return f; });
  D('process-status', 'process', 'The status of PROCESS: run, exit, signal, failed or deleted.', ([p]) => S.intern(P.statusOf(proc(p, 'process-status'))));
  D('process-exit-status', 'process', 'The exit code of PROCESS, or the signal number when it was killed; 0 while it runs.', ([p]) => P.exitStatusOf(proc(p, 'process-exit-status')));
  D('process-live-p', 'process', '#t while PROCESS runs.', ([p]) => P.live(proc(p, 'process-live-p')));
  L.alias('process-live?', 'process-live-p');
  D('process-type', 'process', 'Always real: every process is a PTY.', ([p]) => (proc(p, 'process-type'), S.intern('real')));
  D('process-get', 'process prop', 'The value of PROP on PROCESS, or #f.', ([p, k]) => { const v = proc(p, 'process-get').plist.get(S.sym(k, 'process-get').name); return v === undefined ? false : v; });
  D('process-put', 'process prop value', 'Set PROP on PROCESS.', ([p, k, v]) => { proc(p, 'process-put').plist.set(S.sym(k, 'process-put').name, v); return v; });
  D('process-plist', 'process', 'The properties of PROCESS as a plist.', ([p]) => S.listOf([...proc(p, 'process-plist').plist].flatMap(([k, v]) => [S.intern(k), v])));
  D('process-query-on-exit-flag', 'process', 'Whether exiting asks about PROCESS (recorded only).', ([p]) => proc(p, 'process-query-on-exit-flag').queryOnExit);
  D('set-process-query-on-exit-flag', 'process flag', 'Record whether exiting asks about PROCESS.', ([p, f]) => { proc(p, 'set-process-query-on-exit-flag').queryOnExit = S.truthy(f); return f; });
  D('process-send-string', 'process string', 'Send STRING to PROCESS as input.', ([p, s]) => {
    const q = proc(p, 'process-send-string'); S.str(s, 'process-send-string');
    if (q.exited || q.deleted) throw new S.SchemeError('process-error', `process-send-string: ${q.name} is not running`, [q]);
    host.send(q, s, 'process-send-string');
    return S.UNSPEC;
  });
  D('process-send-eof', 'process', 'Send end of input (C-d) to PROCESS.', ([p]) => {
    const q = proc(p, 'process-send-eof'); host.send(q, '\x04', 'process-send-eof'); return q;
  });
  D('interrupt-process', 'process', 'Send C-c to the foreground job on the PTY of PROCESS.', ([p]) => {
    const q = proc(p, 'interrupt-process'); host.send(q, '\x03', 'interrupt-process'); return q;
  });
  for (const name of ['kill-process', 'delete-process']) blocking(name, 'process', 'End PROCESS and remove it from the process list.', function* ([p]) {
    const q = proc(p, name);
    if (!q.deleted) yield new S.Block(host.kill(q, name), `kill process ${q.sid}`);
    return q;
  });
  blocking('accept-process-output', '[process [seconds]]', 'Wait for output and its filter; #t for new output, #f at EOF or after SECONDS.', function* ([p, s]) {
    const procs = absent(p) ? P.all() : [proc(p, 'accept-process-output')];
    return yield* P.waitForOutput(procs, absent(s) ? null : secs(s, 'accept-process-output'));
  });
  blocking('process-wait', 'process [seconds]', 'Wait for PROCESS to exit and its callbacks to drain, then return its status.', function* ([p, s]) {
    const q = proc(p, 'process-wait');
    const done = q.callback && q.callback === P.threads.current ? q.exit.promise : q.callbacksDone.promise;
    const expired = absent(s) ? null : Promise.withResolvers<true>();
    const timer = expired ? setTimeout(() => expired.resolve(true), secs(s, 'process-wait') * 1000) : undefined;
    try {
      if (yield new S.Block(expired ? Promise.race([done, expired.promise]) : done, `process ${q.sid}`))
        throw new S.SchemeError('timeout', `process-wait: ${q.name} did not exit in ${s} s`, [q]);
      return P.exitStatusOf(q);
    } finally { clearTimeout(timer); }
  });
  D('%process-list-refresh', '', 'Render *Process List* and return its buffer id.', () => {
    if (host.where) throw new S.SchemeError('cannot-block', '%process-list-refresh: cannot wait here', []);
    return host.refreshList();
  }, function* () {
    const value = host.refreshList();
    return value instanceof Promise ? yield new S.Block(value, 'the process list') : value;
  });
  D('%process-summary', 'process', 'The host summary of PROCESS as an alist, or #f.', ([p]) => host.summary(proc(p, '%process-summary')));
  return { kw, spawnOpts, absent, secs, blocking };
}
