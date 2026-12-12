// host.proc for the suites: the desktop program's child processes (host-native.ts over native/src/proc.rs) in
// the shape the core sees, run here by node:child_process, so a suite on the Node host can use Ed.proc with
// real programs from PATH. argv only (no shell), each child in a session of its own, signals to its group;
// timeout (TERM, then KILL after 500 ms), maxBytes (killed, truncated), merge and lossy as the natives have
// them. Every spawn is recorded in `calls`, for a suite to check the argv and options it was given.
import { execFile, spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { accessSync, closeSync, fchmodSync, fstatSync, openSync, statSync, realpathSync, constants, mkdtempSync, writeFileSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitIndexHost } from './index-host.mts';
import { readRegular } from './checked-local-files.mts';

const keeper = fileURLToPath(new URL('./proc-group.mjs', import.meta.url));
const signals = new Set(['TERM', 'KILL', 'INT', 'HUP', 'QUIT', 'STOP', 'CONT', 'USR1', 'USR2']);

export type ProcExit = { code: number | null; signal: string | null; timedOut: boolean; truncated: boolean; stdoutComplete?: boolean; groupComplete?: boolean; error?: string };
export type ProcHandler = (kind: 'prepared' | 'out' | 'err' | 'exit', data: string | ProcExit) => void;
export interface SpawnOptions { cwd?: string; cwdHandle?: number; startGate?: boolean; waitGroup?: boolean; pin?: { executable: string; cwd: string }; env?: Record<string, string | null>; clearEnv?: boolean; timeout?: number; maxBytes?: number; lossy?: boolean; rawStdout?: boolean; merge?: boolean; pty?: [number, number] }
export interface FakeProc {
  supportsStartGate: true;
  gitIndex: ReturnType<typeof gitIndexHost>;
  openCwd(path: string | null): { path: string; id: number; valid(): boolean; revision(): string | null; close(): void };
  environment(key: string): string | undefined;
  executable(file: string): string | null;
  vcProgram(tool: 'git' | 'jj'): string | null;
  gitView(common: string, object: string, refs: string, data: string): { path: string; close(): void };
  jjTomlCopy(text: string): { path: string; close(): void };
  jjView(repoId: string | null, repoDir: string, workspaceId: string | null, workspaceDir: string): { path: string; close(): void };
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
function findProgram(name: string, PATH: string, cwd?: string) {
  const search = !name.includes('/');
  let denied = false;
  for (const dir of search ? PATH.split(':') : ['']) {
    const candidate = search ? (dir || '.') + '/' + name : name;
    const file = cwd && !path.isAbsolute(candidate) ? cwd + '/' + candidate : candidate;
    try {
      if (statSync(file).isFile()) { accessSync(file, constants.X_OK); return candidate; }
      denied = true;
    } catch (e) {
      const { code, message } = e as NodeJS.ErrnoException;
      if (code === 'EACCES') denied = true;
      else if (code !== 'ENOENT' && code !== 'ENOTDIR') throw new Error(`cannot run ${name}: ${message}`);
    }
  }
  throw new Error(`cannot run ${name}: ${denied ? 'Permission denied' : 'No such file or directory'}`);
}

// libuv already reaped the keeper. The number here can ONLY be used for observation:
// even a recycled PGID means the original group finished; it must never receive a signal.
// The keeper itself performed group KILL before dying (see proc-group.mjs).
async function waitGroupExit(group: number) {
  try { process.kill(-group, 0); } // existence query, no signal delivered
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') return; throw e; }
  if (process.platform === 'linux') {
    const mounts = (await readFile('/proc/self/mountinfo', 'utf8')).split('\n').map(l => l.split(' '));
    const mount = mounts.findLast(m => m[4] === '/proc'), sep = mount?.indexOf('-') ?? -1;
    const nsPid = /^NSpid:[ \t]*(.*)$/m.exec(await readFile('/proc/self/status', 'latin1'))?.[1].trim();
    if (!mount || mount[3] !== '/' || mount[sep + 1] !== 'proc' || mount[sep + 3].split(',').some(o =>
      o.startsWith('hidepid=') && o !== 'hidepid=0' && o !== 'hidepid=off') || await readlink('/proc/self') !== String(process.pid) ||
      (nsPid !== undefined && nsPid !== String(process.pid)))
      throw new Error('partial process table');
  }
  for (let ms = 5; ; ms = Math.min(ms * 2, 250)) {
    let active = false;
    if (process.platform === 'linux') {
      for (const pid of await readdir('/proc')) {
        if (!/^[0-9]+$/.test(pid)) continue;
        if (Number(pid) === group) return; // the original keeper was reaped: proven reuse
        let stat;
        try { stat = await readFile(`/proc/${pid}/stat`, 'latin1'); }
        catch (e) { if (['ENOENT', 'ESRCH'].includes((e as NodeJS.ErrnoException).code!)) continue; throw e; }
        const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ', 18);
        if (fields.length !== 18) throw new Error('incomplete process stat');
        // A zombie thread-group leader can still have other threads holding its files.
        if (Number(fields[2]) === group && (fields[0] !== 'Z' || Number(fields[17]) > 1)) active = true;
      }
    } else {
      const { stdout } = await promisify(execFile)('/bin/ps', ['-axo', 'pid=,pgid=,stat=']);
      for (const line of stdout.trim().split('\n')) {
        const [pid, pgid, stat] = line.trim().split(/\s+/);
        if (!stat || !Number.isInteger(Number(pgid))) throw new Error('incomplete process list');
        if (Number(pid) === group) return;
        if (Number(pgid) === group && !stat.startsWith('Z')) active = true;
      }
    }
    if (!active) return;
    await delay(ms);
  }
}

export function fakeProc(): FakeProc {
  // Fixture programs are selected by the harness, not from a checkout or child environment.
  const tools = Object.fromEntries(['git', 'jj'].map(tool => {
    const dir = (process.env.PATH ?? '').split(path.delimiter).find(d => path.isAbsolute(d) && runnable(path.join(d, tool)));
    return [tool, dir ? realpathSync(path.join(dir, tool)) : null];
  }));
  let next = 1;
  let nextCwd = 0;
  const cwds = new Map<number, { fd: number; path: string; valid(): boolean }>();
  type Gate = 'pending' | 'waiting' | 'armed';
  const kids = new Map<number, { child: ChildProcess; signal(sig: string): boolean; stdinOpen: boolean; gate?: Gate }>();
  const calls: FakeProc['calls'] = [];
  return {
    calls,
    gitIndex: gitIndexHost(),
    supportsStartGate: true,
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
      cwds.set(id, { fd, path: canonical, valid });
      if (!valid()) { close(); throw new Error('Compile directory changed'); }
      return { path: canonical, id, valid, close, revision() {
        if (!cwds.has(id)) return null;
        const s = fstatSync(fd, { bigint: true });
        return `${s.dev}:${s.ino}:${s.ctimeNs}:${s.size}`;
      } };
    },
    environment: key => process.env[key],
    vcProgram: tool => tools[tool],
    gitView(common, object, refs, data) {
      if (!path.isAbsolute(common) || !['sha1', 'sha256'].includes(object) || !['files', 'reftable'].includes(refs)) throw Error('Unsupported Git repository format');
      const dir = mkdtempSync('/tmp/edwin-git.'), close = () => rmSync(dir, { recursive: true, force: true });
      try {
        writeFileSync(path.join(dir, 'config'), `[core]\nrepositoryFormatVersion=1\nbare=false\n[extensions]\nobjectFormat=${object}\nrefStorage=${refs}\n` + data);
        mkdirSync(path.join(dir, 'info'));
        for (const n of ['objects', 'refs', 'reftable', 'packed-refs', 'logs', 'shallow', 'info/attributes', 'info/exclude', 'info/sparse-checkout'])
          symlinkSync(path.join(common, n), path.join(dir, n));
        return { path: dir, close };
      } catch (e) { close(); throw e; }
    },
    jjTomlCopy(text) {
      const dir = mkdtempSync('/tmp/edwin-vc.'), close = () => rmSync(dir, { recursive: true, force: true });
      try { writeFileSync(path.join(dir, 'config.toml'), text); return { path: dir, close }; }
      catch (e) { close(); throw e; }
    },
    jjView(repoId, repoDir, workspaceId, workspaceDir) {
      if (repoId === null && workspaceId === null) throw Error('Missing jj config identity');
      const entries = [['repos', repoId, repoDir, 'config-id'], ['workspaces', workspaceId, workspaceDir, 'workspace-config-id']] as const;
      for (const [, id, p, marker] of entries) {
        if (Buffer.byteLength(p) > 4096 || Buffer.from(p).toString() !== p || p !== realpathSync(p) || !statSync(p).isDirectory() ||
            id !== null && (id.length !== 20 || !/^[0-9a-f]+$/.test(id)) || readRegular(path.join(p, marker), 20) !== id)
          throw Error('Unverified jj configuration identity');
      }
      const root = mkdtempSync('/tmp/edwin-jj.'), dirs = new Map<string, number>();
      const mkdir = (p: string) => { mkdirSync(p, { mode: 0o700 }); dirs.set(p, openSync(p, constants.O_DIRECTORY)); return p; };
      const denyWrite = (p: string, flags: number) => {
        try { closeSync(openSync(p, flags, 0o600)); }
        catch (e) { if (['EACCES', 'EPERM', 'EROFS'].includes((e as NodeJS.ErrnoException).code!)) return; throw e; }
        throw Error('Writable jj configuration registry');
      };
      let closed = false;
      const close = () => {
        if (closed) return; closed = true;
        for (const fd of dirs.values()) { try { fchmodSync(fd, 0o700); } finally { closeSync(fd); } }
        rmSync(root, { recursive: true, force: true });
      };
      try {
        dirs.set(root, openSync(root, constants.O_DIRECTORY));
        const jj = mkdir(path.join(root, 'jj'));
        for (const [kind, id, p] of entries) {
          if (id === null) continue;
          const bucket = mkdir(path.join(jj, kind)), registration = mkdir(path.join(bucket, id));
          const file = path.join(registration, 'metadata.binpb');
          const bytes = Buffer.from(p), n = bytes.length;
          const tag = n < 128 ? [10, n] : [10, 128 | (n & 127), n >> 7];
          writeFileSync(file, Buffer.concat([Buffer.from(tag), bytes]), { flag: 'wx', mode: 0o400 });
          denyWrite(file, constants.O_WRONLY);
        }
        for (const [p, fd] of dirs) {
          fchmodSync(fd, 0o500);
          denyWrite(path.join(p, '.write-check'), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
        }
        return { path: root, close };
      } catch (e) { close(); throw e; }
    },
    executable: file => runnable(file) ? realpathSync(file) : null,
    running: () => [...kids.keys()],
    spawn(argv, opts, on) {
      if (opts.pin) throw new Error('The pathname-based test host cannot launch pinned processes');
      const cwdPin = opts.cwdHandle === undefined ? undefined : cwds.get(opts.cwdHandle);
      if (opts.cwdHandle !== undefined && (!cwdPin?.valid() || opts.cwd !== undefined)) throw new Error('Compile directory changed');
      if (opts.startGate && (!cwdPin || argv.length !== 3 || argv[0] !== 'sh' || argv[1] !== '-c' ||
          !/[^ \t\n\f\r]/.test(argv[2]) || Buffer.byteLength(argv[2]) > 65536 || argv[2].includes('\0') ||
          !opts.merge || !opts.lossy || !opts.waitGroup || opts.pty || opts.rawStdout ||
          opts.clearEnv || opts.timeout !== undefined || opts.maxBytes !== undefined)) throw new Error('Invalid gated compilation');
      const env: Record<string, string> = Object.assign(Object.create(null), opts.clearEnv ? null : process.env);
      for (const [k, v] of Object.entries(opts.env || {})) {
        if (opts.startGate && (!k || /[=\0]/.test(k) || v?.includes('\0'))) throw new Error('Invalid compilation environment');
        if (v === null) delete env[k]; else env[k] = v;
      }
      /* As the natives say it, at once: a program or a directory that is not there. */
      if (opts.cwd && !isDir(opts.cwd)) throw new Error(`cannot run ${argv[0]}: No such file or directory`);
      const cwd = cwdPin && process.platform === 'linux' ? `/proc/${process.pid}/fd/${cwdPin.fd}` : opts.cwd;
      const program = findProgram(argv[0], env.PATH ?? '/bin:/usr/bin', cwd ?? cwdPin?.path);
      if (process.platform !== 'linux' && process.platform !== 'darwin') throw new Error('No POSIX process host on this platform');
      // libuv accepts only a pathname as cwd. Linux's procfs path denotes the still-open
      // directory during spawn; on Darwin inherit the fd and fchdir before execing the keeper.
      // The target inherits that cwd, never the descriptor or the original pathname.
      const child = cwdPin && process.platform === 'darwin'
        ? nodeSpawn('/usr/bin/perl', ['-e',
            'open my $d, "<&=4" or die $!; chdir $d or die $!; close $d; exec {$ARGV[0]} @ARGV; die $!', '--', process.execPath, keeper],
          { env: {}, stdio: ['pipe', 'pipe', 'pipe', 'ipc', cwdPin.fd], detached: true })
        : nodeSpawn(process.execPath, [keeper], { cwd,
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
      const k = { child, signal, stdinOpen: true, gate: opts.startGate ? 'pending' as Gate : undefined };
      kids.set(id, k);
      let bytes = 0, truncated = false, timedOut = false, error: string | undefined, failed: string | null = null;
      let result: { code: number | null; signal: string | null; error?: string } | undefined;
      const offerTimer = opts.startGate ? setTimeout(() => {
        // The keeper has not admitted a release or started any project process.
        k.stdinOpen = false; child.kill('SIGKILL'); on('prepared', 'failed');
      }, 3000) : undefined;
      child.on('message', msg => {
        if (msg === 'stopped') { if (--stops === 0) clearInterval(wakeKeeper); }
        else if (msg === 'prepared') {
          clearTimeout(offerTimer);
          if (k.gate === 'pending' && k.stdinOpen) { k.gate = 'waiting'; on('prepared', 'ready'); }
        }
        else result = msg as typeof result;
      });
      child.send({ argv, env, shell: opts.startGate ? program : undefined }, () => {});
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
      child.on('close', async (code, sig) => {
        clearTimeout(offerTimer);
        if (timer) clearTimeout(timer);
        clearInterval(wakeKeeper);
        let groupComplete: boolean | undefined;
        if (opts.waitGroup) {
          try {
            if (child.pid === undefined) throw new Error('group keeper did not start');
            await waitGroupExit(child.pid); groupComplete = true;
          }
          catch (e) { groupComplete = false; error = `cannot verify process group exit: ${(e as Error).message}`; }
        }
        kids.delete(id);
        if (result) { code = result.code; sig = result.signal as NodeJS.Signals | null; failed = result.error ?? failed; }
        on('exit', { code: failed ? 127 : code, signal: sig ? sig.replace(/^SIG/, '') : null, timedOut, truncated,
          ...(groupComplete !== undefined ? { groupComplete } : {}), ...(error || failed ? { error: error || failed! } : {}) });
      });
      return id;
    },
    write(id, text) {
      const k = kids.get(id);
      if (!k || !k.stdinOpen) return false;
      if (!k.gate) { k.child.stdin!.write(text); return true; }
      if (k.gate !== 'waiting' || text !== 'go\n' || !k.child.connected) return false;
      k.gate = 'armed'; return true;
    },
    closeStdin(id) {
      const k = kids.get(id);
      if (!k || !k.stdinOpen) return;
      k.stdinOpen = false;
      k.child.stdin!.end();
      if (k.gate && k.child.connected) k.child.send(k.gate === 'armed' ? 'release' : 'cancel', () => {});
    },
    kill(id, signal = 'TERM') { return kids.get(id)?.signal(signal) ?? false; },
  };
}
