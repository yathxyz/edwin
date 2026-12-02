// Executed by the hub's shell, NEVER imported into edwind. Keep the target in the hub PTY's
// process group for pty.kill. Its actual descriptors are pipes, not the terminal.
import { spawn } from 'node:child_process';
import { PIPE_CHUNK, PIPE_LIMIT } from './hub-pipe.mts';

const [argv, deadline] = JSON.parse(process.env.EDWIN_PIPE_REQUEST!) as [string[], number];
for (const k of ['EDWIN_PIPE_NODE', 'EDWIN_PIPE_ADAPTER', 'EDWIN_PIPE_REQUEST']) delete process.env[k];
const frame = (line: string) => process.stdout.write(line + '\n');
if (Date.now() >= deadline) { frame('t'); } else {
  const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
  let finished = false;
  const stop = () => {
    // The hub exec'd us as its session leader. Kill the group, including descendants still
    // holding a pipe, even if edwind disconnected before it could issue pty.kill.
    child.kill('SIGKILL');
    try { process.kill(-process.pid, 'SIGKILL'); } catch { /* not a PTY group leader */ }
  };
  const end = (line: string, kill = false) => {
    if (finished) return;
    finished = true; clearTimeout(timer);
    frame(line);
    if (kill) stop();
  };
  const failure = (message: string) => '!' + Buffer.from(message).subarray(0, PIPE_CHUNK).toString('base64');
  const timer = setTimeout(() => end('t', true), Math.max(0, deadline - Date.now()));
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) process.on(signal, stop);
  process.stdout.on('error', stop);
  for (const [stream, tag] of [[child.stdout, 'o'], [child.stderr, 'e']] as const) {
    let total = 0;
    stream.on('data', (bytes: Buffer) => {
      if (finished) return;
      if ((total += bytes.length) > PIPE_LIMIT) return end(failure('Process output exceeds capture limit'), true);
      for (let i = 0; i < bytes.length; i += PIPE_CHUNK) frame(tag + bytes.subarray(i, i + PIPE_CHUNK).toString('base64'));
    });
  }
  child.on('error', e => end(failure(e.message)));
  child.on('close', code => end('x' + (code ?? '-')));
}
