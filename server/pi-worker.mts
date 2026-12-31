// The standalone V8 owner does not load Node modules. Private pipes carry
// one SDK invocation. Do not echo data or SDK errors to stderr.
import { createInterface } from 'node:readline';
import { ModelsError } from '@earendil-works/pi-ai';
import { piRound } from './pi-provider.mts';
import { ambientAccounts, PiStoreError } from './pi-store.mts';

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (event: unknown) => process.stdout.write(JSON.stringify(event) + '\n');
// The owner closes the pipe to cancel. A token that Pi is renewing at that moment is still stored: this process
// ends by itself when nothing is left to do, or after Pi's own limit for a renewal.
const closed = new AbortController();
lines.once('close', () => {
  closed.abort();
  setTimeout(() => process.exit(1), 20000).unref();
});
try {
  const input = lines[Symbol.asyncIterator]();
  const read = async () => JSON.parse((await input.next()).value ?? '');
  const request = await read();
  if (request.ambient) send(await ambientAccounts());
  else if (request.login) {
    const { loginPi } = await import('./pi-login.mts');
    const signal = AbortSignal.any([closed.signal, AbortSignal.timeout(300000)]);
    try {
      await loginPi(request.login, request.choice, {
        signal,
        async prompt(p) {
          signal.throwIfAborted();
          if (p.type === 'manual_code' && p.signal) {
            // Pi also waits for its own loopback callback. Never put the redirect into editor history.
            return new Promise<string>((_, reject) => {
              p.signal!.addEventListener('abort', () => reject(new Error('Closed')), { once: true });
              signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
            });
          }
          if (p.type === 'select' && p.options.some(o => o.id === 'browser')) return 'browser';
          send(p);
          return (await read()).trim();
        },
        notify(e) { if (e.type === 'auth_url' || e.type === 'device_code') send(e); },
      });
      send({ type: 'saved' });
    } catch (e) {
      const cause = e instanceof ModelsError ? e.cause : e;
      if (cause instanceof PiStoreError) send({ type: 'failed', message: cause.message });
      else throw e;
    }
  } else {
    const round = piRound(request, closed.signal);
    let step = await round.next();
    while (!step.done) {
      send(step.value);
      step = await round.next(await read());
    }
    send(step.value);
  }
  if (!closed.signal.aborted) {
    await new Promise(resolve => process.stdout.write('', resolve)); // An exit drops what the pipe has not taken yet.
    process.exit();
  }
} catch { process.exitCode = 1; }
finally { lines.close(); }
