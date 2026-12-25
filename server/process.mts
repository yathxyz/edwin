// Processes through the hub (spec §4.8: R4.43, R4.44, R4.45; R9.22; R14.12). edwind never calls
// child_process: a process is a hub PTY session that this module opens over server.hub (hub.mts) with
// `pty.open` and a `spawn` of `{argv: [shell, "-c", command], shell, cwd, env}`; the hub only ever runs the
// shells its hello names (docs/hub-protocol.md). Output arrives as `pty.out` and goes to the process's filter or into
// its buffer at the process mark; `pty.exit` runs the sentinel. The sid is `ed-` followed by 16 random
// base32 characters, so a hub that shows its sessions can tell edwind's own apart (R9.22).
//
// Callbacks (filters, sentinels) are Scheme procedures, so they run on background threads of the scheduler
// (threads.mts, R4.40): one thread per output chunk or exit, queued per process so a filter that blocks does
// not let a later chunk overtake it. A thread's edits to a shared buffer are sequenced by the scheduler at
// its end (R4.41). The waiting primitives (make-process for the hub's reply, kill-process, call-process,
// process-wait, accept-process-output) are generator primitives that yield S.Block.
//
// Logging (R15.10): sids, names of events and error codes; never a command string, input or output.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sha256, writeNewFile } from './files.mts';
import { HubError, KILL_TIMEOUT_MS } from './hub.mts';
import { HubPipe, type PipeStream } from './hub-pipe.mts';
import { jsonToScheme } from './threads.mts';
import type { Server, Log, EdBuffer, SchemeValue } from './main.mts';
import type { Hub, HubMessage, HubRequest, Summary } from './hub.mts';
import type { Thread } from './threads.mts';
import type { SBuf } from './buffers.mts';
import { lexicalPath, realEntry } from './buffers.mts';
import type { By } from './proto.mts';
import { exitEvent, installProcessPrimitives, LIST_BUFFER, LIST_BUFFER_ID, Process, ProcessRegistry, stripAnsi } from '../src/process-registry.mts';
import type { ExitInfo, ProcessInit, ProcessStatus, SpawnOptions } from '../src/process-registry.mts';

/* pty.exit as the hub sends it (HubMessage types `code` as an err's string code). */
export interface PtyExitMsg { t?: string; sid?: string; code?: number | null; signal?: number | null; reason?: string }
/* The spawn of pty.open. */
interface SpawnPty { argv: string[]; shell: string; cwd?: string; env?: Record<string, string> }
interface HubSpawnOptions extends SpawnOptions {
  owner?: EdBuffer | null; collect?: boolean; pipe?: HubPipe;
  saveOutput?: (ctx: EdJobContext) => Promise<void>;
}
interface Collection {
  text: string;
  bytes: number;
  done: PromiseWithResolvers<void>;
  overflowed: boolean;
  status: number | null;                         // Scheme result, even if the process job failed
}

export const name = 'process';
export const COLLECT_MAX_BYTES = 4 << 20;           // raw UTF-8 bytes, before stripping terminal escapes
export const SID_PREFIX = 'ed-';
/* Shells whose -c syntax accepts the TERM prefix of R4.44 (the hub sets TERM itself). */
export const POSIX_SHELLS = ['bash', 'sh', 'zsh'];
export const TERM_PREFIX = 'export TERM=dumb NO_COLOR=1; ';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCM_FILE = path.join(HERE, '..', 'scm', 'process.scm');
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const SERVER_BY: By = { kind: 'server' };

/* A fresh sid: `ed-` and 16 base32 characters (80 random bits), matching ^[A-Za-z0-9_-]{1,64}$ (R4.43). */
export function newSid(): string {
  const bytes = randomBytes(10); let bits = 0, acc = 0, out = '';
  for (const b of bytes) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; out += BASE32[(acc >> bits) & 31]; } }
  return SID_PREFIX + out;
}

class HubProcess extends Process {
  epoch: number | null = null;
  stream: number | null = null;
  out = 0;
  readonly collect: Collection | null;
  readonly pipe?: HubPipe;
  job!: EdJob<number>;
  jobContext: EdJobContext | null = null;
  opening: Promise<HubProcess> | null = null;
  killing: Promise<void> | null = null;
  constructor(o: ProcessInit & Pick<HubSpawnOptions, 'collect' | 'pipe'>) {
    super(o);
    this.pipe = o.pipe;
    this.collect = o.collect ? { text: '', bytes: 0, done: Promise.withResolvers<void>(), overflowed: false, status: null } : null;
    void this.collect?.done.promise.catch(() => {});
  }
}

export class Processes extends ProcessRegistry<HubProcess> {
  readonly server: Server;
  readonly log: Log;
  readonly jobs: EdJobs;
  // Route hub events for every PTY. Only ordinary processes get a handle in the inherited Scheme registry.
  readonly routes = new Map<string, HubProcess>();
  listTimer: NodeJS.Timeout | null = null;
  constructor(server: Server) {
    const threads = server.threads;
    super(server.L, server.Ed, {
      get current() { return threads.current; },
      spawn: (body, opts) => threads.spawn(body, opts),
      holdCurrent: t => threads.holdCurrent(t as Thread),
    });
    this.server = server; this.log = server.log; this.jobs = this.Ed.jobs;
  }
  get hub(): Hub { return this.server.hub; }
  hubErr(e: unknown, who: string): SchemeValue { return this.hub.toCondition(e, who); }
  private forget(sid: string): void { this.routes.delete(sid); this.byId.delete(sid); }

  /* ---------- spawning (R4.43) ---------- */
  /* The spawn acknowledgement and the process lifetime are distinct. Interrupting a Scheme waiter
     abandons only its wait, including before the hub replies. */
  start(o: HubSpawnOptions, timeout: number | null = null) {
    const S = this.S, hub = this.hub;
    if (!hub.up) throw new S.SchemeError('hub-error', `${o.who}: ${hub.unreachable().message}`, []);
    const shell = o.shell || hub.defaultShell();
    const argv = o.command === null ? [shell] : [shell, '-c', o.command];
    const sid = newSid(), p = new HubProcess({ ...o, env: this.server.Ed.agentEnv(o.env ?? undefined) as Record<string, string> | undefined ?? null, sid, argv, shell, buffer: null });
    const spawn: SpawnPty = { argv, shell };
    if (o.cwd) spawn.cwd = o.cwd;
    if (p.env) spawn.env = p.env;
    const ready = Promise.withResolvers<HubProcess>();
    void ready.promise.catch(() => {});
    const { collect } = p;
    const owner = o.owner ?? o.buffer ?? null;
    p.job = this.jobs.start({ name: `Process ${p.name}`, owner, foreground: collect !== null, private: !!p.pipe }, async ctx => {
      if (o.buffer) p.setBuffer(o.buffer);
      this.routes.set(sid, p);
      if (!p.pipe) this.byId.set(sid, p);
      p.jobContext = ctx;
      ctx.progress({ message: 'Starting process' });
      this.log.info('process', { event: 'spawn', sid, shell });
      p.opening = hub.request({ t: 'pty.open', sid, cols: p.cols, rows: p.rows, spawn }).then(reply => {
        p.pid = reply.pid === undefined ? null : reply.pid; p.epoch = reply.epoch; p.stream = reply.stream; p.out = reply.out || 0;
        if (!p.exited) { p.status = 'run'; p.alive = true; }
        if (reply.cwd && !p.cwd) p.cwd = reply.cwd;
        if (reply.exit) this.finish(p, reply.exit);
        this.scheduleList();
        return p;
      }, e => {
        // A dropped spawn acknowledgement does not prove that the hub didn't start it.
        if (!p.pipe || !(e instanceof HubError && (e.code === 'unavailable' || e.code === 'timeout'))) this.forget(sid);
        p.status = 'failed'; p.exited = true; p.exit.resolve();
        this.discardCallbacks(p);
        p.setBuffer(null);
        this.log.info('process', { event: 'refused', sid, code: e.code || null });
        if (e instanceof HubError && e.code !== 'unavailable' && e.code !== 'timeout') throw new S.SchemeError('process-error', `${o.who}: ${e.message}`, [e.code]);
        throw this.hubErr(e, o.who);
      });
      ctx.onCancel(() => {
        if (this.ownerDead(p)) this.discardCallbacks(p);
        return this.kill(p).catch(e => { this.log.warn('process', { event: 'cancel', sid, code: e.code || null }); });
      });
      let timer: NodeJS.Timeout | undefined;
      let status: number;
      try {
        await p.opening;
        ctx.throwIfCancelled();
        ready.resolve(p);
        ctx.progress({ message: 'Running' });
        const done = p.pipe?.done.promise ?? collect?.done.promise ?? p.exit.promise;
        if (timeout !== null) {
          const expired = Promise.withResolvers<never>();
          timer = setTimeout(() => expired.reject(new S.SchemeError('timeout', `${o.who}: the command did not finish in ${timeout} s`, [p])), Math.min(timeout * 1000, 2 ** 31 - 1));
          timer.unref();
          await Promise.race([done, expired.promise]);
        } else await done;
        ctx.throwIfCancelled();
        if (p.pipe) await p.callbacksDone.promise;
        status = this.exitStatusOf(p);
        if (collect) collect.status = status;
        if (status !== 0 || p.exitReason !== 'exited') {
          throw new S.SchemeError('process-error', exitEvent(p.exitCode, p.exitSignal, p.exitReason).trim(), collect ? [status] : [p]);
        }
      } finally {
        clearTimeout(timer);
        p.jobContext = null;
        if (collect || p.pipe) {
          if (collect?.status === null) collect.text = '';
          try { await this.kill(p); }
          catch (e) {
            // A disconnected pipe or overflowing PTY still needs forgetting on reconnect.
            if (!p.pipe && !collect?.overflowed) { this.forget(sid); p.deleted = true; }
          }
        }
      }
      if (o.saveOutput) { ctx.throwIfCancelled(); await o.saveOutput(ctx); }
      return status;
    });
    void p.job.promise.catch(ready.reject);
    return { p, ready: ready.promise };
  }

  kill(p: HubProcess): Promise<void> {
    if (p.killing) return p.killing;
    p.killing = (async () => {
      try { await p.opening; } catch { if (!p.pipe || !this.routes.has(p.sid)) return; }
      if (p.deleted) return;
      try { await this.hub.request({ t: 'pty.kill', sid: p.sid, forget: true }, KILL_TIMEOUT_MS); }
      catch (e) { if (!(e instanceof HubError && e.code === 'not_found')) throw e; }
      this.forget(p.sid); p.deleted = true;
      if (!p.exited) this.finish(p, { code: null, signal: null, reason: 'killed' });
      p.status = 'deleted'; this.scheduleList();
    })();
    void p.killing.catch(() => { p.killing = null; });
    return p.killing;
  }

  /* ---------- hub events ---------- */
  onOut(msg: HubMessage): void {
    const p = this.routes.get(msg.sid!); if (!p) return;
    p.out = typeof msg.out === 'number' ? msg.out : p.out;
    this.deliver(p, msg.d);
  }
  override deliver(p: HubProcess, d: string | undefined): void {
    if (typeof d !== 'string' || !d) return;
    if (p.pipe) { p.pipe.feed(d); return; }
    const { collect } = p;
    if (collect) {
      if (collect.overflowed || p.exited) return;
      collect.bytes += Buffer.byteLength(d);
      if (collect.bytes > COLLECT_MAX_BYTES) {
        collect.overflowed = true;
        collect.text = '';
        collect.done.reject(new this.S.SchemeError('process-error', `call-process: command output exceeds ${COLLECT_MAX_BYTES} bytes`, []));
        return;
      }
      collect.text += d;
    }
    p.jobContext?.write(stripAnsi(d));
    super.deliver(p, d);
  }
  onExit(msg: PtyExitMsg): void {
    const p = this.routes.get(msg.sid!); if (!p || p.exited) return;
    this.finish(p, { code: msg.code === undefined ? null : msg.code, signal: msg.signal === undefined ? null : msg.signal, reason: msg.reason || 'exited' });
  }
  /* The Summary of one of our sessions changed: an exit we did not see as pty.exit (disconnected then) counts. */
  onSession(s: Summary): void {
    const p = this.routes.get(s.sid); if (!p) return;
    if (p.alive && s.alive === false && !p.exited) { const ex = s.pty && s.pty.exit; this.finish(p, ex ? { code: ex.code, signal: ex.signal, reason: ex.reason } : { code: null, signal: null, reason: 'unknown' }); }
    this.scheduleList();
  }
  onGone(msg: HubMessage): void {
    const p = this.routes.get(msg.sid!); if (!p) return;
    if (!p.exited) this.finish(p, { code: null, signal: null, reason: 'deleted' });
    this.forget(p.sid); p.deleted = true; p.status = 'deleted';
    this.scheduleList();
  }
  /* The hub came back: re-attach to every live process, resuming its stream where we left it. */
  onUp(): void {
    for (const p of this.routes.values()) {
      if (p.job.state === 'cancelled' || p.collect?.overflowed || p.pipe?.ended) {
        void this.kill(p).catch(e => { this.log.warn('process', { event: 'cancel', sid: p.sid, code: e.code || null }); });
        continue;
      }
      if (!p.alive || p.exited) continue;
      const req: HubRequest & { t: 'pty.open'; resume?: { stream: number; out: number } } = { t: 'pty.open', sid: p.sid, cols: p.cols, rows: p.rows };
      if (p.stream !== null) req.resume = { stream: p.stream, out: p.out };
      this.hub.request(req).then(r => {
        if (p.exited) return;
        p.epoch = r.epoch; p.stream = r.stream; p.out = r.out || 0;
        if (r.resumed && typeof r.replay === 'string' && r.replay) this.deliver(p, r.replay);   // a snapshot (not resumed) would repeat what the buffer holds
        if (r.exit) this.finish(p, r.exit);
        this.log.info('process', { event: 'reattached', sid: p.sid, resumed: !!r.resumed });
      }, e => {
        this.log.info('process', { event: 'reattach failed', sid: p.sid, code: e.code || null });
        if (e instanceof HubError && (e.code === 'not_found' || e.code === 'kind_mismatch')) { this.finish(p, { code: null, signal: null, reason: 'deleted' }); this.forget(p.sid); p.deleted = true; }
      });
    }
  }
  override finish(p: HubProcess, ex: ExitInfo): void {
    if (p.exited) return;
    p.pipe?.finish(ex.reason === 'exited' && ex.code === 0);
    super.finish(p, ex);
    p.collect?.done.resolve();
    this.log.info('process', { event: 'exit', sid: p.sid, code: p.exitCode, signal: p.exitSignal, reason: p.exitReason });
  }

  protected ownerDead(p: HubProcess): boolean {
    const owner = p.job.owner;
    return !!owner && typeof owner !== 'string' && !this.E.buffers.includes(owner);
  }

  /* ---------- status from the Summary (R4.43) ---------- */
  statusOf(p: Process): ProcessStatus {
    const s = this.hub.sessions.get(p.sid);
    if (s && !p.deleted) {
      if (s.alive) return p.exited ? p.status : 'run';
      const ex = s.pty && s.pty.exit;
      if (ex) return ex.reason === 'spawn_failed' ? 'failed' : ex.signal !== null && ex.signal !== undefined ? 'signal' : 'exit';
      return p.exited ? p.status : 'exit';
    }
    return p.status;
  }
  exitStatusOf(p: Process): number {
    const s = this.hub.sessions.get(p.sid);
    const ex = s && !s.alive && s.pty ? s.pty.exit : null;
    if (ex) return ex.signal !== null && ex.signal !== undefined ? ex.signal : (ex.code === null || ex.code === undefined ? 0 : ex.code);
    if (!p.exited) return 0;
    return p.exitSignal !== null ? p.exitSignal : (p.exitCode === null ? 0 : p.exitCode);
  }

  /* ---------- *Process List* (R9.22) ---------- */
  protected override extraRows(): string[][] {
    const rows: string[][] = [];
    /* Sessions of an earlier edwind run, still in the hub's list under the ed- prefix. */
    for (const s of this.hub.sessions.values()) {
      if (!s.sid.startsWith(SID_PREFIX) || this.routes.has(s.sid) || s.kind !== 'pty') continue;
      const ex = s.pty && s.pty.exit;
      rows.push(['(earlier run)', s.pty && s.pty.pid !== undefined ? String(s.pty.pid) : '--', s.alive ? 'run' : ex ? `exit ${ex.signal !== null && ex.signal !== undefined ? ex.signal : ex.code}` : 'exit', '(none)', s.pty && s.pty.argv ? path.basename(s.pty.argv[0] || '') : '?', s.sid, s.pty && s.pty.argv ? s.pty.argv.slice(1).join(' ') : '']);
    }
    return rows;
  }
  listBuffer(): SBuf {
    const { Ed, buffers } = this.server;
    let sb = buffers.byId.get(LIST_BUFFER_ID);
    if (sb) return sb;
    const ed = Ed.getBufferCreate(LIST_BUFFER); ed.mode = 'special-mode'; ed.readOnly = true;
    sb = buffers.resolve(LIST_BUFFER_ID, false) as SBuf;
    sb.readOnly = 'server special buffer';
    return sb;
  }
  async refreshList(create?: boolean): Promise<SBuf | null> {
    const sb = create ? this.listBuffer() : this.server.buffers.byId.get(LIST_BUFFER_ID);
    if (!sb) return null;
    await this.server.buffers.replaceText(sb, this.render(), SERVER_BY);
    sb.savedText = sb.text; sb.savedHash = sha256(sb.savedText);
    return sb;
  }
  scheduleList(): void {
    if (this.listTimer || !this.server.buffers || !this.server.buffers.byId.has(LIST_BUFFER_ID)) return;
    this.listTimer = setTimeout(() => { this.listTimer = null; this.refreshList(false).catch(e => this.log.warn('process', { event: 'list', error: e.message })); }, 50);
    this.listTimer.unref();
  }

  override shutdown(): void { if (this.listTimer) clearTimeout(this.listTimer); super.shutdown(); }
}

// The hub never receives the destination. A private staging file keeps failed writes and
// cancellations from publishing a partial attachment. link (unlike rename) never replaces.
async function saveOutput(server: Server, file: string, chunks: Buffer[], ctx: EdJobContext): Promise<void> {
  const { auth } = server;
  const destination = () => {
    const dst = realEntry(lexicalPath(auth, file));
    auth.checkWrite(dst); auth.agent?.checkNamed(dst);
    if (auth.inState(dst)) throw new Error('Cannot save process output in edwind’s state directory');
    return dst;
  };
  const dst = destination();
  await writeNewFile(dst, chunks, () => {
    ctx.throwIfCancelled();
    if (destination() !== dst) throw new Error('Process output directory changed');
  });
}

/* ---------- the module ---------- */
export async function install(server: Server): Promise<void> {
  const { L, Ed } = server, S = L.S, E = Ed.E;
  const P = new Processes(server);
  server.processes = P;
  // Use the same inventory as list-processes without touching its special buffer.
  server.defineCommand('process-report', () => ({ value: { text: P.render() } }));
  const hub = server.hub;
  hub.on('pty.out', m => P.onOut(m));
  hub.on('pty.exit', m => P.onExit(m as unknown as PtyExitMsg));
  hub.on('session', s => P.onSession(s));
  hub.on('gone', m => P.onGone(m));
  hub.on('up', () => P.onUp());
  hub.on('down', () => {
    // A snapshot on reconnect cannot certify that no pipe frames were lost.
    for (const p of P.routes.values()) p.pipe?.fail('hub-error', 'Lost the process hub connection');
  });
  server.statusProviders.push(() => ({ processes: P.routes.size }));
  /* A killed shared buffer leaves its processes without one; output to a buffer Edwin no longer lists is
     discarded (insertAtMark checks), as Emacs discards output to a killed buffer. */
  server.buffers.on('killed', sb => { for (const p of P.byId.values()) if (p.buffer === sb.ed) p.setBuffer(null); });

  const { kw, spawnOpts, absent, secs, blocking } = installProcessPrimitives(P, {
    where: 'server',
    cwd(dir, who) {
      if (dir !== null && !path.isAbsolute(dir)) throw new S.SchemeError('error', `${who}: :cwd must be an absolute path`, [dir]);
      return dir;
    },
    start: opts => P.start(opts).ready,
    send(p, text, who) {
      try { hub.ptyInput(p.sid, text); } catch (e) { throw P.hubErr(e, who); }
    },
    async kill(p, who) {
      p.job.cancel();
      try { await P.kill(p); }
      catch (e) { if (e instanceof HubError) throw P.hubErr(e, who); throw e; }
    },
    async refreshList() { await P.refreshList(true); return LIST_BUFFER_ID; },
    summary(p) { const s = hub.sessions.get(p.sid); return s ? jsonToScheme(S, s) : false; },
  });
  /* The job may already be finished with callbacks pending, even for a local-only buffer. */
  const stop = L.D('%stop-dead-process-callbacks', '', 'Stop process callbacks whose owner was killed.', () => { P.stopDeadCallbacks(); return S.UNSPEC; });
  stop.where = 'server';
  L.addHook('buffer-list-update-hook', stop);
  Ed.hooks.hubProgram = (argv: string[], ms: number, output?: (stream: PipeStream, text: string) => void, input?: string | null, file?: string) => {
    const who = 'process-run-async';
    const error = (kind: string, message: string) => new S.SchemeError(kind, `${who}: ${message}`, []);
    const raw: Buffer[] | undefined = file === undefined ? undefined : [];
    const pipe: HubPipe = new HubPipe(error,
      output && ((stream, text) => P.enqueue(p, 'out', function* () { output(stream, text); })),
      raw, input ? () => { if (p.job.state === 'running') hub.ptyInput(p.sid, input); } : undefined);
    const shell = hub.defaultShell();
    // No program arguments in shell syntax, even for Nu. Use the same Node and adapter as the
    // daemon, not a project-controlled executable from PATH. stdin goes over the PTY, never spawn.env.
    const command = shell === 'nu' ? 'exec $env.EDWIN_PIPE_NODE $env.EDWIN_PIPE_ADAPTER'
      : 'exec "$EDWIN_PIPE_NODE" "$EDWIN_PIPE_ADAPTER"';
    // A literal-argv run belongs to its future, not the current buffer.
    const { p } = P.start({ who, name: who, shell, command, cols: 120, rows: 40, pipe,
      saveOutput: raw && file !== undefined ? async ctx => {
        if ((await pipe.done.promise)[0] !== 0) return;
        try { await saveOutput(server, file, raw, ctx); }
        catch (e) { throw error('process-error', e.message); }
      } : undefined,
      env: { EDWIN_PIPE_NODE: process.execPath, EDWIN_PIPE_ADAPTER: path.join(HERE, 'hub-pipe-runner.mts'),
        EDWIN_PIPE_REQUEST: JSON.stringify([argv, Date.now() + ms, input ? Buffer.byteLength(input) : 0]) } });
    // Also cover a lost start/exit frame or a hub too busy to schedule its child. The adapter
    // independently enforces this deadline, including while the connection is unavailable.
    const timer = setTimeout(() => pipe.fail('timeout', `${who}: process timed out`), ms);
    timer.unref();
    const result = Promise.all([pipe.done.promise, p.job.promise]).then(([v]) => v).finally(() => clearTimeout(timer));
    void p.job.promise.catch(() => pipe.fail('process-error', 'Process job stopped'));
    return { result, cancel: () => p.job.cancel() };
  };
  /* (%call-process command . opts) -> (status . output): a PTY run to completion (R4.44). */
  blocking('%call-process', 'command &rest :shell :cwd :env :size :timeout', `Run COMMAND to completion in a hub PTY; (exit-status . output) with ANSI sequences stripped. Signals process-error if raw output exceeds ${COLLECT_MAX_BYTES} bytes.`, function* ([command, ...rest]) {
    const who = 'call-process';
    S.str(command, who);
    const o = kw(rest, who);
    for (const k of ['buffer', 'display', 'infile', 'destination']) delete o[k];   // the Scheme wrapper handles the destination
    const so = spawnOpts(o, who);
    if (!hub.up) throw new S.SchemeError('hub-error', `${who}: ${hub.unreachable().message}`, []);
    const shell = so.shell || hub.defaultShell();
    const cmd = POSIX_SHELLS.includes(shell) ? TERM_PREFIX + command : command;
    const timeout = absent(o.timeout) ? null : secs(o.timeout, who);
    const { p } = P.start({ ...so, shell, name: 'call-process', command: cmd, owner: E.current, collect: true }, timeout);
    const collect = p.collect!;
    const result = p.job.promise.catch(e => {
      if (p.job.state === 'failed' && collect.status !== null) return collect.status;
      throw e;
    });
    const status = yield new S.Block(result, `process ${p.sid}`);
    return S.cons(status, stripAnsi(collect.text));
  });

  L.evalText(fs.readFileSync(SCM_FILE, 'utf8'));
}

export async function shutdown(server: Server): Promise<void> { if (server.processes) server.processes.shutdown(); }
