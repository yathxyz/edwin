// Executed by the hub's shell, NEVER imported into edwind. Keep the target in the hub PTY's
// process group for pty.kill. Its actual descriptors are pipes, not the terminal.
import { spawn } from 'node:child_process';
import { PIPE_CHUNK, PIPE_LIMIT } from './hub-pipe.mts';

const [argv, deadline, inputBytes = 0] = JSON.parse(process.env.EDWIN_PIPE_REQUEST!) as [string[], number, number?];
for (const k of ['EDWIN_PIPE_NODE', 'EDWIN_PIPE_ADAPTER', 'EDWIN_PIPE_REQUEST']) delete process.env[k];
const frame = (line: string) => process.stdout.write(line + '\n');
if (Date.now() >= deadline) { frame('t'); } else {
  let child: ReturnType<typeof spawn> | undefined;
  let finished = false;
  const stop = () => {
    // The hub exec'd us as its session leader. Kill the group, including descendants still
    // holding a pipe, even if edwind disconnected before it could issue pty.kill.
    child?.kill('SIGKILL');
    try { process.kill(-process.pid, 'SIGKILL'); } catch { process.stdin.destroy(); }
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
  const start = (input?: Buffer) => {
    if (finished) return;
    if (Date.now() >= deadline) return end('t');
    const target = child = spawn(argv[0], argv.slice(1), { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'], shell: false });
    for (const [stream, tag] of [[target.stdout!, 'o'], [target.stderr!, 'e']] as const) {
      let total = 0;
      stream.on('data', (bytes: Buffer) => {
        if (finished) return;
        if ((total += bytes.length) > PIPE_LIMIT) return end(failure('Process output exceeds capture limit'), true);
        for (let i = 0; i < bytes.length; i += PIPE_CHUNK) frame(tag + bytes.subarray(i, i + PIPE_CHUNK).toString('base64'));
      });
    }
    target.on('error', e => end(failure(e.message)));
    target.on('close', code => end('x' + (code ?? '-')));
    if (input) {
      target.stdin!.on('error', e => { if ((e as NodeJS.ErrnoException).code !== 'EPIPE') end(failure(e.message), true); });
      target.stdin!.end(input);
    }
  };
  if (!inputBytes) start();
  else if (!Number.isSafeInteger(inputBytes) || inputBytes < 0 || inputBytes > PIPE_LIMIT)
    end(failure('Invalid process input length'));
  else {
    // No shell interpolation, canonical line limit, terminal echo, or EOF-as-data. Read the
    // entire bounded payload before launching: losing the hub cannot submit a partial message.
    const stdin = process.stdin;
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.on('error', e => end(failure(e.message), true));
    const incomplete = () => end(failure('Incomplete process input'));
    stdin.once('end', incomplete);
    stdin.on('readable', function read() {
      const input: Buffer | null = stdin.read(inputBytes);
      if (input === null) return;
      stdin.removeListener('readable', read); stdin.removeListener('end', incomplete); stdin.destroy();
      if (input.length !== inputBytes) return end(failure('Incomplete process input'));
      start(input);
    });
    frame('r');
  }
}
