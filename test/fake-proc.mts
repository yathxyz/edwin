// host.proc for the suites: the desktop program's child processes (host-native.ts over native/src/proc.rs) in
// the shape the core sees, run here by node:child_process, so a suite on the Node host can use Ed.proc with
// real programs from PATH. argv only (no shell), each child in a session of its own, signals to its group;
// timeout (TERM, then KILL after 500 ms), maxBytes (killed, truncated), merge and lossy as the natives have
// them. Every spawn is recorded in `calls`, for a suite to check the argv and options it was given.
import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { accessSync, closeSync, fstatSync, openSync, statSync, realpathSync, constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const keeper = fileURLToPath(new URL('./proc-group.mts', import.meta.url));
const signals = new Set(['TERM', 'KILL', 'INT', 'HUP', 'QUIT', 'STOP', 'CONT', 'USR1', 'USR2']);

export type ProcExit = { code: number | null; signal: string | null; timedOut: boolean; truncated: boolean; stdoutComplete?: boolean; error?: string };
export type ProcHandler = (kind: 'out' | 'err' | 'exit', data: string | ProcExit) => void;
export interface SpawnOptions { cwd?: string; cwdHandle?: number; pin?: { executable: string; cwd: string }; env?: Record<string, string | null>; clearEnv?: boolean; timeout?: number; maxBytes?: number; lossy?: boolean; rawStdout?: boolean; merge?: boolean }
export interface FakeProc {
  openCwd(path: string | null): { path: string; id: number; valid(): boolean; close(): void };
  environment(key: string): string | undefined;
  executable(file: string): string | null;
  spawn(argv: string[], opts: SpawnOptions, on: ProcHandler): number;
  write(id: number, text: string): boolean;
  closeStdin(id: number): void;
  kill(id: number, signal?: string): boolean;
  /* each spawn, in order */
  calls: { id: number; argv: string[]; opts: SpawnOptions }[];
  /* the children not yet ended */
  running(): number[];
}

const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const runnable = (p: string) => { try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; } };
function findProgram(name: string, PATH: string) {
  if (name.includes('/')) return runnable(name);
  return PATH.split(':').some(d => d && runnable(path.join(d, name)));
}

export function fakeProc(): FakeProc {
  let next = 1;
  let nextCwd = 0;
  const cwds = new Map<number, { fd: number; valid(): boolean }>();
  const kids = new Map<number, { child: ChildProcess; signal(sig: string): boolean; stdinOpen: boolean }>();
  const calls: FakeProc['calls'] = [];
  return {
    calls,
    openCwd(name) {
      if (process.platform !== 'linux' && process.platform !== 'darwin') throw new Error('No checked process directory on this platform');
      const spelling = name ?? process.cwd(), canonical = realpathSync(spelling);
      const fd = openSync(canonical, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const id = ++nextCwd;
      const valid = () => {
        if (!cwds.has(id)) return false;
        try {
          const current = statSync(spelling, { bigint: true }), opened = fstatSync(fd, { bigint: true });
          return opened.dev === current.dev && opened.ino === current.ino && realpathSync(spelling) === canonical;
        } catch { return false; }
      };
      const close = () => { if (cwds.delete(id)) closeSync(fd); };
      cwds.set(id, { fd, valid });
      if (!valid()) { close(); throw new Error('Compile directory changed'); }
      return { path: canonical, id, valid, close };
    },
    environment: key => process.env[key],
    executable: file => runnable(file) ? realpathSync(file) : null,
    running: () => [...kids.keys()],
    spawn(argv, opts, on) {
      if (opts.pin) throw new Error('The pathname-based test host cannot launch pinned processes');
      const cwdPin = opts.cwdHandle === undefined ? undefined : cwds.get(opts.cwdHandle);
      if (opts.cwdHandle !== undefined && (!cwdPin?.valid() || opts.cwd !== undefined)) throw new Error('Compile directory changed');
      const env: Record<string, string> = opts.clearEnv ? {} : { ...process.env } as Record<string, string>;
      for (const [k, v] of Object.entries(opts.env || {})) { if (v === null) delete env[k]; else env[k] = v; }
      /* As the natives say it, at once: a program or a directory that is not there. */
      if (!findProgram(argv[0], env.PATH || '') || (opts.cwd && !isDir(opts.cwd))) throw new Error(`cannot run ${argv[0]}: No such file or directory`);
      if (process.platform !== 'linux' && process.platform !== 'darwin') throw new Error('No POSIX process host on this platform');
      // libuv accepts only a pathname as cwd. Linux's procfs path denotes the still-open
      // directory during spawn; on Darwin inherit the fd and fchdir before execing the keeper.
      // The target inherits that cwd, never the descriptor or the original pathname.
      const child = cwdPin && process.platform === 'darwin'
        ? nodeSpawn('/usr/bin/perl', ['-e',
            'open my $d, "<&=4" or die $!; chdir $d or die $!; close $d; exec {$ARGV[0]} @ARGV; die $!', '--', process.execPath, keeper],
          { env: {}, stdio: ['pipe', 'pipe', 'pipe', 'ipc', cwdPin.fd], detached: true })
        : nodeSpawn(process.execPath, [keeper], { cwd: cwdPin ? `/proc/${process.pid}/fd/${cwdPin.fd}` : opts.cwd,
            env: {}, stdio: ['pipe', 'pipe', 'pipe', 'ipc'], detached: true });
      const id = next++;
      calls.push({ id, argv: argv.slice(), opts: { ...opts } });
      let stops = 0, wakeKeeper: NodeJS.Timeout | undefined;
      const signal = (sig: string) => {
        const name = ('SIG' + sig) as NodeJS.Signals;
        if (!child.connected || !signals.has(sig)) return false;
        // STOP stops the keeper too. Resume just that ChildProcess handle (not the
        // group) until it acknowledges STOP; the target stays stopped until CONT.
        if (sig === 'STOP' && ++stops === 1)
          wakeKeeper = setInterval(() => child.kill('SIGCONT'), 10);
        child.send(name, () => {}); // racing a closed channel is an already-ended job
        return true;
      };
      const k = { child, signal, stdinOpen: true };
      kids.set(id, k);
      let bytes = 0, truncated = false, timedOut = false, error: string | undefined, failed: string | null = null;
      let result: { code: number | null; signal: string | null; error?: string } | undefined;
      child.on('message', msg => {
        if (msg === 'stopped') { if (--stops === 0) clearInterval(wakeKeeper); }
        else result = msg as typeof result;
      });
      child.send({ argv, env }, () => {});
      const decoders = { out: new TextDecoder('utf-8', { fatal: !opts.lossy }), err: new TextDecoder('utf-8', { fatal: !opts.lossy }) };
      const take = (kind: 'out' | 'err') => (chunk: Buffer) => {
        if (truncated || error) return;
        if (opts.maxBytes !== undefined && bytes + chunk.length > opts.maxBytes) { chunk = chunk.subarray(0, opts.maxBytes - bytes); truncated = true; }
        bytes += chunk.length;
        let text: string;
        try { text = kind === 'out' && opts.rawStdout ? chunk.toString('latin1') : decoders[kind].decode(chunk, { stream: !truncated }); }
        catch { error = 'its output is not UTF-8 text'; signal('KILL'); return; }
        if (text) on(opts.merge ? 'out' : kind, text);
        if (truncated) signal('KILL');
      };
      child.stdout!.on('data', take('out'));
      child.stderr!.on('data', take('err'));
      child.stdin!.on('error', () => {});
      let timer = opts.timeout ? setTimeout(() => {
        timedOut = true; signal('TERM'); timer = setTimeout(() => signal('KILL'), 500);
      }, opts.timeout) : null;
      child.on('error', e => { failed = `cannot run ${argv[0]}: ${(e as NodeJS.ErrnoException).code === 'ENOENT' ? 'No such file or directory' : e.message}`; });
      child.on('close', (code, sig) => {
        if (timer) clearTimeout(timer);
        clearInterval(wakeKeeper); kids.delete(id);
        if (result) { code = result.code; sig = result.signal as NodeJS.Signals | null; failed = result.error ?? failed; }
        on('exit', { code: failed ? 127 : code, signal: sig ? sig.replace(/^SIG/, '') : null, timedOut, truncated, ...(error || failed ? { error: error || failed! } : {}) });
      });
      return id;
    },
    write(id, text) { const k = kids.get(id); if (!k || !k.stdinOpen) return false; k.child.stdin!.write(text); return true; },
    closeStdin(id) { const k = kids.get(id); if (k && k.stdinOpen) { k.stdinOpen = false; k.child.stdin!.end(); } },
    kill(id, signal = 'TERM') { return kids.get(id)?.signal(signal) ?? false; },
  };
}
