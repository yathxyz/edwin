// POSIX group keeper for fakeProc. libuv reaps an exited child before 'close', so a
// saved PGID in the test host is not an ownership handle. Only this live session
// leader signals its own group. The target gets stdio but not the private channel.
// This entry runs in a fresh Node process for every target. Keep it plain JS so
// loading the TypeScript stripper isn't part of each supervised call.
import { spawn } from 'node:child_process';

const killGroup = () => process.kill(-process.pid, 'SIGKILL');
// These signals are for the program, not the supervisor. Caught dispositions reset
// to the default on exec; the target has its normal signal handling.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'SIGUSR1', 'SIGUSR2'])
  process.on(sig, () => {});

process.once('message', ({ argv, env, shell }) => {
  process.kill(-process.pid, 0); // refuse to start outside the host-created group
  process.on('disconnect', killGroup);
  let waiting = shell !== undefined, stopped = false, ended = false;
  let action, pendingSignal;
  const finish = (code, signal, error) => {
    if (ended) return;
    ended = true;
    // Queue the real program's result before cleaning every remaining group member,
    // including ourselves. No dependence on EOF from the program's descendants.
    process.send({ code, signal, error }, killGroup);
  };
  const launch = () => {
    const target = spawn(shell ?? argv[0], argv.slice(1), { argv0: argv[0], env, stdio: shell ? ['ignore', 1, 2] : 'inherit' });
    target.once('exit', (code, sig) => finish(code, sig));
    target.once('error', e => {
      if (!shell) { finish(127, null, e.message); return; }
      const code = e.code === 'ENOENT' ? 127 : 126;
      process.stderr.write(`edwin: cannot run sh: ${e.message}\n`, () => finish(code, null));
    });
  };
  if (!waiting) launch();
  // The keeper runs only its own code under an empty environment. Gate actions
  // share the ordered signal channel; none of them become project stdin.
  process.on('message', msg => {
    if (ended) return;
    if (msg === 'release' || msg === 'cancel') {
      action = msg;
    } else {
      process.kill(-process.pid, msg);
      if (msg === 'SIGSTOP') { stopped = true; process.send('stopped'); }
      else if (msg === 'SIGCONT') stopped = false;
      else if (waiting) pendingSignal = msg;
    }
    if (waiting && !stopped && pendingSignal) { finish(null, pendingSignal); return; }
    if (waiting && !stopped && action) {
      waiting = false;
      if (action === 'release') launch(); else finish(125, null);
    }
  });
  if (waiting) process.send('prepared');
});
