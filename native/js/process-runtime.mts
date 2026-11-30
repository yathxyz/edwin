// Standalone PTYs use the same process objects and Scheme interface as edwind, with local child I/O.
import { installProcessPrimitives, LIST_BUFFER, LIST_BUFFER_ID, Process, ProcessRegistry, stripAnsi } from '../../src/process-registry.mts';
import type { ProcessScheduler, SpawnOptions } from '../../src/process-registry.mts';
import { jsonToScheme } from '../../server/scheme-values.mts';

const CALL_MAX_BYTES = 16 * 1024 * 1024;

class LocalProcesses extends ProcessRegistry {
  private readonly children = new Map<Process, EdProc>();
  private nextId = 0;
  private listTimer: number | null = null;

  start(o: SpawnOptions) {
    const { Ed, S } = this;
    const shell = o.shell ?? 'sh', argv = o.command === null ? [shell] : [shell, '-c', o.command];
    const sid = `local-${++this.nextId}`;
    const p = new Process({ ...o, argv, shell, sid });
    let child: EdProc;
    try {
      child = Ed.proc.spawn(argv, {
        cwd: o.cwd ?? undefined, env: o.env ?? undefined, pty: [o.cols, o.rows], lossy: true,
        onOut: (text: string) => this.deliver(p, text),
      });
    } catch (error) {
      p.setBuffer(null);
      throw error;
    }
    p.pid = globalThis.__n.procPid?.(child.id) ?? null;
    p.alive = true; p.status = 'run';
    this.children.set(p, child);
    this.byId.set(sid, p);
    void child.exit.then(exit => {
      this.children.delete(p);
      this.finish(p, { code: exit.code, signal: exit.signalNumber, reason: exit.error ? 'read_error' : 'exited' });
      if (exit.error) Ed.reportError(new S.SchemeError('process-error', `${p.name}: ${exit.error}`, [p]));
    });
    this.scheduleList();
    return p;
  }

  send(p: Process, text: string, who: string) {
    try {
      if (this.children.get(p)?.write(text)) return;
    } catch (error) {
      this.L.signal('process-error', `${who}: ${this.Ed.errorText(error)}`);
    }
    this.L.signal('process-error', `${who}: ${p.name} is not running`);
  }

  async kill(p: Process) {
    this.children.get(p)?.kill('KILL');
    await p.exit.promise;
    this.byId.delete(p.sid);
    p.deleted = true;
    p.status = 'deleted';
    this.scheduleList();
  }

  protected ownerDead(p: Process) { return !!p.buffer && !this.E.buffers.includes(p.buffer); }

  bufferKilled(buffer: EdBuffer) {
    for (const p of this.byId.values()) {
      if (p.buffer !== buffer) continue;
      this.discardCallbacks(p);
      p.setBuffer(null);
    }
    this.scheduleList();
  }

  refreshList(show: boolean) {
    const Ed = this.Ed;
    const b = show ? Ed.getBufferCreate(LIST_BUFFER) : Ed.getBuffer(LIST_BUFFER);
    if (b) {
      b.mode = 'special-mode';
      const text = this.render();
      if (b.text !== text) b.text = text;
      b.modified = false; b.readOnly = true;
      if (show) Ed.popToBuffer(b, true);
      Ed.scheduleRender();
    }
    return LIST_BUFFER_ID;
  }

  scheduleList() {
    if (this.listTimer !== null || !this.Ed.getBuffer(LIST_BUFFER)) return;
    this.listTimer = setTimeout(() => { this.listTimer = null; this.refreshList(false); }, 50);
  }
}

export function installStandaloneProcesses(threads: ProcessScheduler) {
  const { Ed, L } = globalThis, { S } = L;
  const registry = new LocalProcesses(L, Ed, threads);
  const { kw, spawnOpts, absent, secs, blocking } = installProcessPrimitives(registry, {
    cwd(dir, who) {
      dir ??= Ed.compile?.directory(Ed.E.current) ?? Ed.host.files!.cwd;
      if (Ed.hooks.remoteFiles?.isPath(dir)) L.signal('process-error', `${who}: local processes cannot run in an SSH directory`);
      return Ed.host.files!.resolve(dir);
    },
    start: opts => registry.start(opts),
    send: (p, text, who) => registry.send(p, text, who),
    kill: p => registry.kill(p),
    refreshList: () => registry.refreshList(true),
    summary: p => jsonToScheme(S, { sid: p.sid, pid: p.pid, alive: p.alive, status: p.status, cwd: p.cwd, argv: p.argv, cols: p.cols, rows: p.rows }),
  });
  const killed = Ed.hooks.bufferKilled;
  Ed.hooks.bufferKilled = b => { killed?.(b); registry.bufferKilled(b); };

  blocking('%local-call-process', 'command &rest :shell :cwd :env :timeout :size', 'Run a local shell command and collect its output; :size selects a PTY.', function* ([command, ...rest]) {
    const who = 'call-process', input = S.str(command, who), opts = kw(rest, who);
    for (const key of Object.keys(opts)) if (!['shell', 'cwd', 'env', 'timeout', 'size'].includes(key))
      L.signal('user-error', `${who}: unknown option :${key}`);
    const { shell, cwd, env, cols, rows } = spawnOpts(opts, who);
    const timeout = absent(opts.timeout) ? undefined : secs(opts.timeout, who) * 1000;
    const pty: EdProcSpawnOptions['pty'] = absent(opts.size) ? undefined : [cols, rows];
    const out: string[] = [];
    const child = Ed.proc.spawn([shell ?? 'sh', '-c', input], {
      cwd: cwd ?? undefined, env: { TERM: 'dumb', ...env }, pty, timeout, merge: true, lossy: true, maxBytes: CALL_MAX_BYTES,
      onOut: chunk => { out.push(chunk); },
    });
    let complete = false;
    try {
      child.closeStdin();
      const exit = (yield new S.Block(child.exit, 'a local process')) as EdProcExit;
      complete = true;
      if (exit.timedOut) L.signal('process-error', `${who}: command timed out`);
      if (exit.error || exit.truncated || exit.stdoutComplete === false || exit.code === null)
        L.signal('process-error', `${who}: ${exit.error || (exit.truncated ? 'command output exceeded 16 MiB' : exit.signal ? `command killed by ${exit.signal}` : 'incomplete command output')}`);
      return S.cons(exit.code, stripAnsi(out.join('')));
    } finally {
      if (!complete) child.kill('KILL');
    }
  });
}
