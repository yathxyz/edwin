// POSIX group keeper for fakeProc. libuv reaps an exited child before 'close', so a
// saved PGID in the test host is not an ownership handle. Only this live session
// leader signals its own group. The target gets stdio but not the private channel.
import { spawn } from 'node:child_process';

const killGroup = () => process.kill(-process.pid, 'SIGKILL');
// These signals are for the program, not the supervisor. Caught dispositions reset
// to the default on exec; the target has its normal signal handling.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'SIGUSR1', 'SIGUSR2'] as const)
  process.on(sig, () => {});

process.once('message', (request: { argv: string[]; env: NodeJS.ProcessEnv }) => {
  process.kill(-process.pid, 0); // refuse to start outside the host-created group
  process.on('disconnect', killGroup);
  const { argv, env } = request;
  const target = spawn(argv[0], argv.slice(1), { env, stdio: 'inherit' });
  const finish = (code: number | null, signal: string | null, error?: string) => {
    // Queue the real program's result before cleaning every remaining group member,
    // including ourselves. No dependence on EOF from the program's descendants.
    process.send!({ code, signal, error }, killGroup);
  };
  target.once('exit', (code, sig) => finish(code, sig));
  target.once('error', e => finish(127, null, e.message));
  process.on('message', (sig: NodeJS.Signals) => {
    process.kill(-process.pid, sig);
    if (sig === 'SIGSTOP') process.send!('stopped');
  });
});
