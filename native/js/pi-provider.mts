import { piLoginChoices } from '../../server/ai-models.mts';
import type { PiCatalog, PiInput, PiStep, PiStream, ModelSignal } from '../../server/ai-models.mts';

const worker = () => ['@node@', '--no-warnings', '@worker@'];

// Nix supplies this public table from the same pi-ai installation as the worker.
export const piCatalog: PiCatalog = {} /* @catalog@ */;

type LoginEvent = { type: 'text' | 'secret' | 'select' | 'manual_code'; message: string; options?: { label: string; id: string }[] }
  | { type: 'auth_url'; url: string } | { type: 'device_code'; verificationUri: string; userCode: string }
  | { type: 'saved' };

export function piFileName() {
  const H = globalThis.EdNativeHost;
  return H.resolve(H.join(H.env('PI_CODING_AGENT_DIR') || H.join(H.HOME, '.pi/agent'), 'auth.json'));
}

export async function connectPi(connected: (choice: string) => void, selected?: string) {
  if (Ed.hooks.cancelPiLogin) return Ed.message('Sign-in already running. M-x microagent-abort cancels.');
  const choices = piLoginChoices(piCatalog);
  const choice = selected ?? await Ed.readMini('Connect provider: ', '', () => choices);
  if (!choices.includes(choice)) return Ed.message('Choose a listed Pi provider and method.');
  let pending = '', saved = false, cancelled = false;
  const handoff = Promise.withResolvers<void>();
  const child = Ed.proc.spawn(worker(), {
    clearEnv: true, cwd: '/', maxBytes: 65536, timeout: 310000,
    onOut(data) {
      pending += data;
      const lines = pending.split('\n');
      pending = lines.pop()!;
      for (const line of lines) void handle(line).catch(() => child.kill('KILL'));
    },
  });
  async function handle(line: string) {
    const e: LoginEvent = JSON.parse(line);
    if (cancelled) return;
    if (e.type === 'saved') {
      saved = true;
      child.closeStdin();
    } else if (e.type === 'auth_url' || e.type === 'device_code') {
      const url = e.type === 'auth_url' ? e.url : e.verificationUri;
      if (!url.startsWith('https://') || globalThis.__n.openExternal?.(url, true) !== null)
        throw new Error('Cannot open sign-in page');
      if (e.type === 'auth_url') Ed.message('Finish sign-in in your browser. M-x microagent-abort cancels.');
      else Ed.E.prompt = 'Enter ' + e.userCode + ' in the browser. M-x microagent-abort cancels.';
      Ed.scheduleRender();
      handoff.resolve();
    } else {
      const prompt = e.message + ' ';
      let answer: string | undefined;
      if (e.type === 'select') {
        const label = await Ed.readMini(prompt, '', () => e.options!.map(o => o.label));
        answer = e.options!.find(o => o.label === label)?.id;
      } else answer = e.type === 'text' ? await Ed.readMini(prompt) : await Ed.readSecret(prompt);
      if (answer === undefined || !child.write(JSON.stringify(answer) + '\n')) child.kill('KILL');
    }
  }
  Ed.hooks.cancelPiLogin = () => { cancelled = true; child.kill('KILL'); return true; };
  if (!child.write(JSON.stringify({ login: piFileName(), choice }) + '\n')) child.kill('KILL');
  void child.exit.then(() => {
    Ed.hooks.cancelPiLogin = undefined;
    if (Ed.E.prompt?.endsWith('in the browser. M-x microagent-abort cancels.')) Ed.E.prompt = null;
    if (saved) connected(choice);
    else if (!cancelled) Ed.message('Pi sign-in did not finish. Check the account and private auth.json permissions.');
    handoff.resolve();
    Ed.scheduleRender();
  });
  await handoff.promise;
}

// One private, short-lived Node child. Pinned paths from the Edwin package,
// no shell, user startup scripts, credentials in argv, or persistent session.
export async function* piRound(input: PiInput, signal: ModelSignal): PiStream {
  const failure = { error: 'Pi AI worker failed. Check the Edwin package.' };
  let line = '', ready = Promise.withResolvers<void>();
  const child = Ed.proc.spawn(worker(), {
    clearEnv: true, cwd: '/', maxBytes: 32 * 1024 * 1024, timeout: 600000,
    onOut(data) { line += data; if (line.includes('\n')) ready.resolve(); },
  });
  const kill = () => { child.kill('KILL'); ready.resolve(); };
  void child.exit.then(() => ready.resolve());
  signal.addEventListener('abort', kill, { once: true });
  try {
    let value: PiInput | string | null = input;
    for (;;) {
      if (!child.write(JSON.stringify(value) + '\n')) return failure;
      await ready.promise;
      signal.throwIfAborted();
      if (!line.endsWith('\n')) return failure;
      const event: PiStep = JSON.parse(line);
      line = '';
      ready = Promise.withResolvers<void>();
      if ('result' in event || 'error' in event) return event;
      value = yield event;
    }
  } finally { signal.removeEventListener('abort', kill); child.closeStdin(); kill(); }
}
