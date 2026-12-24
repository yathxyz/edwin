// For frame-reach.test.mts: the real edwinclient in a pseudo terminal on a made-up machine, attached through a relay
// to a test edwind on another made-up machine. The relay keeps every message the frame sends, and can put messages
// of its own among edwind's, as an edwind that somebody else controls could.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EDWIN, makeDir, startEdwind, stopEdwind } from './edit-client.mts';
import type { EdwindChild, Msg, TestDir } from './edit-client.mts';

/* Keep this process's own environment out of everything started here: only what finds the programs stays. */
export function clearEnvironment() {
  const keep = /^(PATH|TMPDIR|NODE_.*|EDWIN_TEST_.*|EDWIND_LOG)$/;
  for (const k of Object.keys(process.env)) if (!keep.test(k)) delete process.env[k];
  process.env.HOME = '/nonexistent';
}

/* The program under test, or why it cannot be tested. */
export function program(): { file: string; skip: false } | { file: ''; skip: string } {
  const dir = process.env.EDWIN_TEST_PROGRAM, no = (skip: string) => ({ file: '' as const, skip });
  if (!dir) return no('EDWIN_TEST_PROGRAM names no directory with a built edwinclient');
  if (process.platform !== 'linux') return no('needs Linux');
  const file = path.join(dir, 'edwinclient');
  if (!fs.existsSync(file)) return no(`${file} does not exist`);
  if (spawnSync('python3', ['-c', 'import pty']).status !== 0) return no('needs python3 on PATH, for the pseudo terminal');
  return { file, skip: false };
}

const token = () => randomBytes(9).toString('hex');
/* A mark that occurs nowhere else; what it belongs to is kept, so that a mark that turns up names its bait. */
export const marks = new Map<string, string>();
export function mark(owner: string) {
  const m = `BAIT${token()}`;
  marks.set(m, owner);
  return m;
}
/* Whose marks TEXT holds. */
export const marksIn = (text: string) => [...new Set([...text.matchAll(/BAIT[0-9a-f]{18}/g)].flatMap(m => marks.get(m[0]) ?? []))];

/* Every file under DIR: its bytes (links as links) and mtime, by name. */
export function tree(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const p = path.join(e.parentPath, e.name), st = fs.lstatSync(p);
    out.set(path.relative(dir, p), e.isDirectory() ? 'directory'
      : e.isSymbolicLink() ? `link ${fs.readlinkSync(p)}`
        : e.isFile() ? `${st.mtimeMs} ${fs.readFileSync(p, 'latin1')}` : 'special');
  }
  return out;
}
/* The names whose entry differs between two trees. */
export const changed = (a: Map<string, string>, b: Map<string, string>) =>
  [...new Set([...a.keys(), ...b.keys()])].filter(k => a.get(k) !== b.get(k)).sort();

/* The person's machine. HOME, the working directory, the names and the title are secrets: nothing here sends them to
   the other side, so if one arrives, the frame has told it. */
export interface Machine {
  root: string; home: string; work: string; config: string; state: string; run: string; outside: string;
  /* Where a plain edwin writes what the probes answered. */
  reports: string;
  env: Record<string, string>;
  secrets: Record<string, string>;
  /* What reached the loopback service, the second edwind's socket and the desktop's opener. */
  loopback: string; secondSocket: string;
  reached: { loopback: string[]; second: string[]; opened(): string[] };
  close(): Promise<void>;
}
const listen = (server: net.Server, at: string | [number, string]) => new Promise<void>((resolve, reject) => {
  server.once('error', reject);
  if (typeof at === 'string') server.listen(at, resolve); else server.listen(at[0], at[1], resolve);
});
export async function machine(): Promise<Machine> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'edr-')));
  const secrets = { environment: mark('an environment variable'), home: `home-${token()}`, 'working directory': `work-${token()}`,
    user: `user-${token()}`, host: `host-${token()}`, 'command line': `title-${token()}` };
  const at = (...p: string[]) => path.join(root, ...p);
  const home = at(secrets.home), work = at(secrets['working directory']), config = path.join(home, '.config'), state = path.join(home, '.local/state'), run = at('run'), outside = at('outside'), reports = at('reports');
  for (const d of [home, work, config, state, run, outside, reports, at('bin'), at('tmp'), path.join(run, 'edwin')]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  /* xdg-open, which only writes down what it was given. */
  fs.writeFileSync(at('bin/xdg-open'), `#!/bin/sh\nprintf '%s\\n' "$1" >>${at('opened')}\n`, { mode: 0o755 });
  const reached = { loopback: [] as string[], second: [] as string[],
    opened: () => fs.existsSync(at('opened')) ? fs.readFileSync(at('opened'), 'utf8').trim().split('\n') : [] };
  const sockets = new Set<net.Socket>();
  /* The first bytes say who connected; a connection counts even if it says nothing. */
  const record = (into: string[]) => net.createServer(s => {
    const i = into.push('') - 1;
    sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {});
    s.on('data', d => {
      into[i] += d.toString('latin1').slice(0, 400);
      if (/^[A-Z]+ .*HTTP\/1/.test(into[i])) s.end(`HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok`);
    });
  });
  const service = record(reached.loopback), second = record(reached.second);
  const secondSocket = path.join(run, 'edwin/edit.sock');
  await listen(service, [0, '127.0.0.1']); await listen(second, secondSocket);
  return {
    root, home, work, config, state, run, outside, reports, secrets, secondSocket, reached,
    loopback: `http://127.0.0.1:${(service.address() as net.AddressInfo).port}`,
    env: { HOME: home, XDG_RUNTIME_DIR: run, TMPDIR: at('tmp'), USER: secrets.user, LOGNAME: secrets.user, HOSTNAME: secrets.host,
      TERM: 'xterm-256color', PATH: `${at('bin')}:${process.env.PATH}`, SHELL: '/bin/sh', EDWIN_BAIT: secrets.environment,
      EDWIN_LOG: at('edwin.log'), EDWIN_SSH: path.join(EDWIN, 'native/tests/fake-ssh'), NODE_NO_WARNINGS: '1' },
    async close() {
      for (const s of sockets) s.destroy();
      await Promise.all([service, second].map(s => new Promise(r => s.close(r))));
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/* A real edwind on its own directories, which refuses the person's machine at PRIVATE_ROOT (both are on this one),
   behind a relay. INIT reaches the frame as the text of edwind's init.scm; edwind itself does not run it, as its own
   server image would, on this machine. */
export interface Other {
  dir: TestDir; socket: string; child: EdwindChild;
  /* What the frame sent, and what edwind itself answered, one JSON message per line. */
  received: string[]; answered: string[];
  inject(msg: Msg): void;
  close(): Promise<void>;
}
export async function otherMachine(privateRoot: string, init: string, notes: Record<string, string>): Promise<Other> {
  const dir = makeDir({ host: 'other' });
  dir.cfg.refusePaths = [...dir.cfg.refusePaths, privateRoot];
  fs.writeFileSync(dir.file, JSON.stringify(dir.cfg));
  for (const [name, text] of Object.entries(notes)) fs.writeFileSync(path.join(dir.dirs.notes, name), text);
  const child = await startEdwind(dir, { env: { XDG_RUNTIME_DIR: dir.dirs.sock, XDG_STATE_HOME: dir.dirs.state, XDG_CONFIG_HOME: dir.dirs.config } });
  const received: string[] = [], answered: string[] = [], frames = new Set<net.Socket>();
  /* Whole lines only, so that an injected message never lands inside another. */
  const lines = (into: string[], to: net.Socket, change = (line: string) => line) => {
    let rest = Buffer.alloc(0);
    return (d: Buffer) => {
      rest = Buffer.concat([rest, d]);
      const end = rest.lastIndexOf(10) + 1;
      if (!end) return;
      const whole = rest.subarray(0, end - 1).toString('utf8').split('\n').map(change);
      into.push(...whole);
      if (!to.destroyed) to.write(whole.join('\n') + '\n');
      rest = rest.subarray(end);
    };
  };
  const withInit = (line: string) => line.includes('"t":"bootstrap-init"') ? JSON.stringify({ ...JSON.parse(line), userInit: init }) : line;
  const relay = net.createServer(frame => {
    const edwind = net.connect(dir.cfg.socket);
    frames.add(frame);
    frame.on('data', lines(received, edwind)); edwind.on('data', lines(answered, frame, withInit));
    for (const [a, b] of [[frame, edwind], [edwind, frame]]) { a.on('error', () => {}); a.on('close', () => b.destroy()); }
    frame.on('close', () => frames.delete(frame));
  });
  const socket = path.join(dir.dirs.sock, 'relay.sock');
  await listen(relay, socket);
  return {
    dir, socket, child, received, answered,
    inject(msg) { for (const f of frames) f.write(JSON.stringify(msg) + '\n'); },
    async close() {
      for (const f of frames) f.destroy();
      await new Promise(r => relay.close(r));
      await stopEdwind(child);
      fs.rmSync(dir.root, { recursive: true, force: true });
    },
  };
}

/* A pseudo terminal from Python's pty module, as Node has none: standard input and output are the terminal's. The
   program is killed when standard input ends; its exit status is the last thing on standard error. */
const PTY = `
import fcntl, os, pty, select, signal, struct, sys, termios
pid, fd = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 160, 0, 0))
    os.execv(sys.argv[1], sys.argv[1:])
while True:
    ready = select.select([0, fd], [], [])[0]
    if fd in ready:
        try: data = os.read(fd, 65536)
        except OSError: data = b''
        if not data: break
        os.write(1, data)
    if 0 in ready:
        data = os.read(0, 65536)
        if not data:
            os.kill(pid, signal.SIGKILL)
            break
        while data: data = data[os.write(fd, data):]
sys.stderr.write('status %d' % os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;
export class Terminal {
  declare child: ChildProcessWithoutNullStreams;
  declare exited: Promise<number>;
  out: Buffer = Buffer.alloc(0);
  status: number | null = null;
  constructor(file: string, args: string[], { cwd, env }: { cwd: string; env: Record<string, string> }) {
    this.child = spawn('python3', ['-c', PTY, file, ...args], { cwd, env });
    let err = '';
    this.child.stderr.on('data', d => { err += d; });
    this.child.stdin.on('error', () => {});
    this.child.stdout.on('data', (d: Buffer) => {
      const from = Math.max(0, this.out.length - 5);
      this.out = Buffer.concat([this.out, d]);
      /* The answers of a dark xterm to what the program asks at the start. */
      const tail = this.out.subarray(from);
      if (tail.includes('\x1b]11;?')) this.type('\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\');
      if (tail.includes('\x1b[c')) this.type('\x1b[?62;22c');
    });
    this.exited = new Promise(resolve => this.child.once('close', () => resolve(this.status = Number(err.match(/status (-?\d+)$/)?.[1] ?? NaN))));
  }
  type(keys: string) { this.child.stdin.write(keys); }
  /* Until READY gives a value; an error that shows the end of the screen otherwise. */
  async until<T>(what: string, ready: () => T | undefined | null | false, ms = 20_000): Promise<T> {
    for (const end = Date.now() + ms;;) {
      const v = ready();
      if (v) return v;
      if (this.status !== null) throw new Error(`the program ended with ${this.status}, waiting for ${what}: ${this.tail()}`);
      if (Date.now() > end) throw new Error(`no ${what} in ${ms} ms: ${this.tail()}`);
      await new Promise(r => setTimeout(r, 20));
    }
  }
  /* KEYS, and until TEXT is drawn after them. */
  shows(text: string, keys = '', ms?: number) {
    const from = keys ? this.out.length : 0;
    if (keys) this.type(keys);
    return this.until(JSON.stringify(text), () => this.out.indexOf(text, from) >= 0, ms);
  }
  /* The end of the output, or all of it after FROM, without its escape sequences. */
  tail(from = Math.max(0, this.out.length - 3000)) { return JSON.stringify(this.out.subarray(from).toString('utf8').replace(/\x1b(\[[0-9;?<>]*[A-Za-z]| q|\][^\x07\x1b]*(\x07|\x1b\\))/g, ' ').replace(/ +/g, ' ').slice(-900)); }
  async close() { if (this.status === null) this.child.stdin.end(); await this.exited; }
}
