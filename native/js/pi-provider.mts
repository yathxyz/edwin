import { piLogins } from '../../server/ai-models.mts';
import type { PiCatalog, PiInput, PiStep, PiStream, ModelSignal } from '../../server/ai-models.mts';

// One private, short-lived Node child for each request, with pinned paths and no shell. It has this process's
// environment, where a provider's key or cloud profile may be. Closing its input cancels it; it is not killed,
// so a token that is being renewed is still stored.
const worker = (options: Partial<EdProcOptions>) => Ed.proc.spawn(['@node@', '--no-warnings', '@worker@'], { env: { NODE_OPTIONS: null }, cwd: '/', ...options });

// Nix supplies this public table from the same pi-ai installation as the worker.
export const piCatalog: PiCatalog = {} /* @catalog@ */;

type LoginEvent = { type: 'text' | 'secret' | 'select' | 'manual_code'; message: string; options?: { label: string; id: string }[] }
  | { type: 'auth_url'; url: string } | { type: 'device_code'; verificationUri: string; userCode: string }
  | { type: 'saved' } | { type: 'failed'; message: string };

export function piFileName() {
  const H = globalThis.EdNativeHost;
  return H.resolve(H.join(H.env('PI_CODING_AGENT_DIR') || H.join(H.HOME, '.pi/agent'), 'auth.json'));
}

/** The providers that Pi can use without a stored account. Pi is asked only if a variable points at one. */
export async function ambientAccounts(): Promise<string[]> {
  if (!Object.values(piCatalog).some(p => p.env.some(name => globalThis.EdNativeHost.env(name)))) return [];
  let out = '';
  const child = worker({ maxBytes: 65536, timeout: 30000, onOut(data) { out += data; } });
  child.write(JSON.stringify({ ambient: true }) + '\n');
  await child.exit;
  try { return JSON.parse(out); } catch { return []; }
}

export async function connectPi(connected: (choice: string) => void, selected?: string) {
  if (Ed.hooks.cancelPiLogin) return Ed.message('Sign-in already running. M-x ai-chat-abort cancels.');
  const choices = piLogins(piCatalog).map(l => l.label);
  const choice = selected ?? await Ed.readMini('Sign in to: ', '', () => choices, { require: true, keepOrder: true });
  if (!choices.includes(choice)) return Ed.message('Choose a provider from the list.');
  let pending = '', saved = false, cancelled = false, problem = 'The sign-in did not finish. Try again with M-x ai-login.';
  const handoff = Promise.withResolvers<void>();
  const child = worker({
    maxBytes: 65536, timeout: 310000,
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
    } else if (e.type === 'failed') problem = e.message;
    else if (e.type === 'auth_url' || e.type === 'device_code') {
      const url = e.type === 'auth_url' ? e.url : e.verificationUri;
      if (!url.startsWith('https://') || globalThis.__n.openExternal?.(url, true) !== null)
        throw new Error('Cannot open sign-in page');
      if (e.type === 'auth_url') Ed.message('Finish sign-in in your browser. M-x ai-chat-abort cancels.');
      else Ed.E.prompt = 'Enter ' + e.userCode + ' in the browser. M-x ai-chat-abort cancels.';
      Ed.scheduleRender();
      handoff.resolve();
    } else {
      const prompt = e.message + ' ';
      let answer: string | undefined;
      if (e.type === 'select') {
        const label = await Ed.readMini(prompt, '', () => e.options!.map(o => o.label));
        answer = e.options!.find(o => o.label === label)?.id;
      } else answer = e.type === 'text' ? await Ed.readMini(prompt) : await Ed.readSecret(prompt);
      if (answer === undefined || !child.write(JSON.stringify(answer) + '\n')) child.closeStdin();
    }
  }
  Ed.hooks.cancelPiLogin = () => { cancelled = true; child.closeStdin(); return true; };
  if (!child.write(JSON.stringify({ login: piFileName(), choice }) + '\n')) child.kill('KILL');
  void child.exit.then(() => {
    Ed.hooks.cancelPiLogin = undefined;
    if (Ed.E.prompt?.endsWith('in the browser. M-x ai-chat-abort cancels.')) Ed.E.prompt = null;
    if (saved) connected(choice);
    else if (!cancelled) Ed.message(problem);
    handoff.resolve();
    Ed.scheduleRender();
  });
  await handoff.promise;
}

export async function* piRound(input: PiInput, signal: ModelSignal): PiStream {
  const failure = { error: 'Pi AI worker failed. Check the Edwin package.' };
  let line = '', ready = Promise.withResolvers<void>();
  const child = worker({
    maxBytes: 32 * 1024 * 1024, timeout: 600000,
    onOut(data) { line += data; if (line.includes('\n')) ready.resolve(); },
  });
  const stop = () => { child.closeStdin(); ready.resolve(); };
  void child.exit.then(() => ready.resolve());
  signal.addEventListener('abort', stop, { once: true });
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
  } finally { signal.removeEventListener('abort', stop); stop(); }
}
