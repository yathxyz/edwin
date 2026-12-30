// The standalone V8 owner does not load Node modules. Private pipes carry
// one SDK invocation. Do not echo data or SDK errors to stderr.
import { createInterface } from 'node:readline';
import { piRound } from './pi-provider.mts';

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
try {
  const input = lines[Symbol.asyncIterator]();
  const read = async () => JSON.parse((await input.next()).value ?? '');
  const request = await read();
  if (request.login) {
    const { loginPi } = await import('./pi-login.mts');
    const signal = AbortSignal.timeout(300000);
    const send = (event: unknown) => process.stdout.write(JSON.stringify(event) + '\n');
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
  } else {
    const round = piRound(request);
    let step = await round.next();
    while (!step.done) {
      process.stdout.write(JSON.stringify(step.value) + '\n');
      step = await round.next(await read());
    }
    process.stdout.write(JSON.stringify(step.value) + '\n');
  }
} catch { process.exitCode = 1; }
finally { lines.close(); }
