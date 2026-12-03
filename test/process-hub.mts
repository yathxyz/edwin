// A test hub that really executes the packaged pipe adapter. No mail or process results are simulated.
// Also usable by non-Node integration suites: node test/process-hub.mts /private/path/hub.sock.
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { FakeHub } from './fake-hub.mts';

export const adapterCommand = 'exec "$EDWIN_PIPE_NODE" "$EDWIN_PIPE_ADAPTER"';

export function installRealAdapters(hub: FakeHub): Set<number> {
  const live = new Set<number>();
  hub.programs.set(adapterCommand, (io, session) => new Promise<number>((resolve, reject) => {
    const sp = session.spawn!;
    // Node's pipe can be a socketpair. Bash treats socket stdin like rsh and
    // sources system/user bashrc unless disabled; a real hub supplies a PTY.
    const child = spawn(sp.argv[0], ['--norc', ...sp.argv.slice(1)], { detached: true, cwd: sp.cwd,
      env: { ...process.env, ...sp.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const pid = child.pid;
    if (pid) live.add(pid);
    session.onKill = () => { if (pid && live.has(pid)) signalGroup(pid, 'SIGHUP'); };
    child.stdin.on('error', (err: NodeJS.ErrnoException) => { if (err.code !== 'EPIPE') reject(err); });
    io.input(d => { if (child.stdin.writable) child.stdin.write(d); });
    // As on a PTY, both adapter descriptors reach edwind in a single stream, with CRLF.
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8'); stream.on('data', (text: string) => io.write(text.replaceAll('\n', '\r\n')));
    }
    child.once('error', reject); child.once('close', code => { if (pid) live.delete(pid); resolve(code ?? 128); });
  }));
  return live;
}

function signalGroup(pid: number, sig: NodeJS.Signals): void {
  try { process.kill(-pid, sig); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e; }
}
export function killAdapters(live: Set<number>): void { for (const pid of live) signalGroup(pid, 'SIGKILL'); }

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 3) throw new Error('usage: node process-hub.mts SOCKET');
  const hub = new FakeHub(process.argv[2]);
  const live = installRealAdapters(hub);
  process.once('exit', () => killAdapters(live));
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => { killAdapters(live); void hub.stop(); });
  await hub.start();
}
