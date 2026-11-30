// The native frame owns its AI jobs. It calls the shared owner directly, not through sync or a socket.
import { installAi } from '../../server/ai.mts';
import { installBrainHttpMemory } from '../../server/ai-brain-memory.mts';
import { byteLength } from '../../server/ai-owner.mts';
import type { AiBuffer, AiClient, AiFrame, AiModels, AiOwner, AiThread, AiThreadOptions } from '../../server/ai-owner.mts';
import { Gate, INFILL_DEADLINE_MS, isLoopbackHost, MAX_CONCURRENT, ProviderModels, REQUEST_DEADLINE_MS, ROUND_RECEIVE } from '../../server/ai-models.mts';
import type { ModelsPlatform } from '../../server/ai-models.mts';
import type { Backend, RoundDelta, RoundResult } from '../../server/models.mts';
import { Aborted, jsonToScheme } from '../../server/scheme-values.mts';
import type { WireMessage } from '../../server/proto.mts';
import type { SchemeGen } from '../../server/threads.mts';
import { merge3 } from '../../src/disk-merge.mts';
import { installStandaloneAnchors } from './anchors-runtime.mts';
import { installStandaloneBoard } from './board-runtime.mts';
import { installStandaloneHistory } from './history-runtime.mts';
import { installStandaloneNotes } from './notes-runtime.mts';
import { installStandaloneProcesses } from './process-runtime.mts';
import { brainProjectionCredential, installStandaloneProjector } from './projector-runtime.mts';

type NativeUrl = { url: string; protocol: string; hostname: string; port: string; origin: string; pathname: string; search: string };
type HttpEvent = { status?: number; headers?: Record<string, string>; chunk?: Uint8Array; done?: boolean; error?: boolean };
interface AiNatives extends EdNatives {
  aiHttpUrl(url: string): NativeUrl | null;
  aiHttpStart(url: string, method: string, headers: Record<string, string>, body: string, deadlineMs: number, maxBytes: number): number;
  aiHttpPoll(id: number): HttpEvent | null;
  aiHttpCancel(id: number): void;
  decodeUtf8(bytes: Uint8Array, normalize?: boolean): string | null;
}
const N = globalThis.__n as AiNatives;
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

// V8 has no DOM AbortController. The native transports use this cancellation subset.
class AbortRound {
  private reason: unknown;
  private readonly listeners = new Set<() => void>();
  aborted = false;
  abort(reason: unknown) {
    if (this.aborted) return;
    this.aborted = true; this.reason = reason;
    for (const fn of this.listeners) fn();
    this.listeners.clear();
  }
  throwIfAborted() { if (this.aborted) throw this.reason; }
  addEventListener(_event: 'abort', fn: () => void) { this.listeners.add(fn); }
  removeEventListener(_event: 'abort', fn: () => void) { this.listeners.delete(fn); }
}

function openHttp(S: typeof L.S): ModelsPlatform['open'] {
  const fail = () => new S.SchemeError('http-error', 'AI model transport failed', []);
  return async ({ url, method, headers, body, deadline, maxBytes, signal }) => {
    signal.throwIfAborted();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new S.SchemeError('timeout', 'AI request passed its deadline', []);
    const id = N.aiHttpStart(url, method, headers, body ?? '', remaining, maxBytes);
    let closed = false, tail: Uint8Array | undefined;
    const cancel = () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener('abort', cancel);
      N.aiHttpCancel(id);
    };
    signal.addEventListener('abort', cancel, { once: true });
    async function event(): Promise<HttpEvent> {
      while (!closed) {
        signal.throwIfAborted();
        const item = N.aiHttpPoll(id);
        if (item) { if (item.error) throw fail(); return item; }
        await delay(8);
      }
      signal.throwIfAborted();
      throw fail();
    }
    try {
      const head = await event();
      if (head.status === undefined || !head.headers) throw fail();
      return { status: head.status, headers: head.headers, cancel, async next() {
        try {
          for (;;) {
            const item = await event();
            if (item.done) { if (tail) throw fail(); cancel(); return null; }
            if (!item.chunk) throw fail();
            let bytes = item.chunk;
            if (tail) {
              bytes = new Uint8Array(tail.length + item.chunk.length);
              bytes.set(tail); bytes.set(item.chunk, tail.length); tail = undefined;
            }
            // Retain at most the incomplete last scalar, not a copy of a complete chunk.
            let i = bytes.length - 1;
            while (i >= 0 && (bytes[i] & 0xc0) === 0x80 && bytes.length - i < 4) i--;
            if (i >= 0) {
              const start = bytes[i], width = start < 0xc0 ? 1 : start < 0xe0 ? 2 : start < 0xf0 ? 3 : 4;
              if (bytes.length - i < width) { tail = bytes.slice(i); bytes = bytes.subarray(0, i); }
            }
            if (!bytes.length) continue;
            const text = N.decodeUtf8(bytes);
            if (text === null) throw fail();
            if (text) return text;
          }
        } catch (e) { cancel(); throw e; }
      } };
    } catch (e) { cancel(); throw e; }
  };
}

function install() {
  const { Ed, L, EdNativeHost: H } = globalThis, { E } = Ed, { S } = L;
  Ed.hooks.mergeDisk = merge3;
  const notes = installStandaloneNotes();
  const log = { error: console.error, warn: console.warn, info: console.info, debug: console.debug };
  const conditionOf: AiOwner['conditionOf'] = e => ({ condition: e instanceof S.SchemeError ? e.kind : 'error',
    report: e instanceof S.SchemeError ? S.errorMessage(e) : 'AI operation failed', restarts: [], backtrace: [] });
  const fail = (message: string) => new S.SchemeError('user-error', message, []);
  const absolute = (file: string) => N.windows() ? /^(?:[a-z]:[/\\]|[/\\]{2}[^/\\])/i.test(file) : file.startsWith('/');
  const relative = (file: string, root: string) => {
    const prefix = root.endsWith('/') ? root : root + '/';
    const inside = N.windows() ? file.toLowerCase().startsWith(prefix.toLowerCase()) : file.startsWith(prefix);
    return inside ? file.slice(prefix.length) || null : null;
  };
  const identity: AiOwner['files']['identity'] = (input, directory) => {
    if (!absolute(input) || Ed.hooks.remoteFiles?.isPath(input)) return null;
    // Use the path's real spelling (not a lexical collapse of `link/..`).
    const real = N.realpath(input);
    if (!real) return null;
    const file = N.windows() ? H.truename(real) : real;
    const key = N.aiFileIdentity(file, directory);
    return key === null ? null : { file, key };
  };
  const override = H.env('EDWIND_CONFIG') || H.env('EDWIND_CONFIG_EXTRA');
  const configFile = H.resolve(override || H.join(H.CONFIG_DIR, 'edit.json'));
  const credentialDir = H.env('CREDENTIALS_DIRECTORY');
  const readText = (file: string, limit: number) => {
    const bytes = N.readRegularFileBytes(file, limit);
    if (bytes === null) return null;
    const text = N.decodeUtf8(bytes);
    if (text === null) throw fail('AI configuration is not UTF-8');
    return text;
  };
  const open = openHttp(S);
  const brainTokenPath = (owner: boolean) => {
    const file = H.env(owner ? 'BRAIN_OWNER_TOKEN_FILE' : 'BRAIN_TOKEN_FILE');
    return file && (absolute(file) ? file : H.join(H.CWD, file));
  };
  const brainConnection = (prefix: readonly unknown[]) => {
    const owner = prefix.at(-1) === '--owner';
    const count = prefix.length - Number(owner), program = prefix[0], script = prefix[count - 1];
    if (typeof program !== 'string' || !(count === 1 && /(?:^|[/\\])brain(?:\.exe)?$/i.test(program)
      || count >= 2 && /(?:^|[/\\])python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(program)
        && typeof script === 'string' && /(?:^|[/\\])brain_cli\.py$/i.test(script)
        && prefix.slice(1, count - 1).every((flag, i, flags) =>
          flag === '-I' || flag === '-B' || flag === '-u' || flag === '-Xutf8'
          || flag === '-X' && flags[i + 1] === 'utf8' || flag === 'utf8' && flags[i - 1] === '-X'))) return null;
    const raw = H.env('BRAIN_URL'), file = brainTokenPath(owner);
    const url = raw && !raw.includes('?') ? N.aiHttpUrl(raw) : null;
    if (!url || !file || url.protocol !== 'https:' && !isLoopbackHost(url.hostname)) return null;
    let token: string | undefined;
    try { token = readText(file, 64 * 1024)?.trim(); } catch { /* Report only the error category. */ }
    if (!token || !/^[!-~]+$/.test(token)) throw fail('Brain token file is not readable or is invalid');
    return { recipient: url.origin + url.pathname.replace(/\/+$/, ''), credential: file, token, fixedLoopback: isLoopbackHost(url.hostname) };
  };
  Ed.hooks.brainTaskPages = prefix => {
    // The stock CLI has no --offset. Read its documented HTTP API with the same
    // launch identity, without forwarding a token across redirects or between pages.
    const connection = brainConnection(prefix);
    if (!connection) return undefined;
    const base = `${connection.recipient}/v1/tasks`;
    const headers = { authorization: `Bearer ${connection.token}` };
    const timeout = Number(L.get('brain-timeout'));
    const deadline = Date.now() + (timeout > 0 && timeout <= 3600 ? timeout * 1000 : 15_000);
    const signal = new AbortRound();
    return async (limit, offset) => {
      try {
        const reply = await open({ url: `${base}?state=open&limit=${limit}&offset=${offset}`,
          method: 'GET', headers, body: '', deadline, maxBytes: 4 * 1024 * 1024, fixedLoopback: connection.fixedLoopback, signal });
        try {
          if (reply.status !== 200) throw fail(`Brain returned HTTP ${reply.status} when reading open tasks`);
          let json = '', chunk;
          while ((chunk = await reply.next()) !== null) json += chunk;
          try { return JSON.parse(json); }
          catch { throw fail('Brain returned invalid task JSON'); }
        } finally { reply.cancel(); }
      } catch (e) {
        if (e instanceof S.SchemeError && e.kind === 'user-error') throw e;
        throw fail('Brain could not be reached while reading open tasks');
      }
    };
  };
  let config: { models?: unknown; brain?: unknown; configDir?: string; stateDir?: string; refusePaths?: string[] } = {};
  let configError = '';
  try {
    const text = readText(configFile, 1024 * 1024);
    if (text === null) { if (override) throw fail('Model configuration could not be read'); }
    else {
      const obj = JSON.parse(text);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)
        || obj.refusePaths !== undefined && (!Array.isArray(obj.refusePaths) || obj.refusePaths.some((p: unknown) => typeof p !== 'string'))
        || obj.configDir !== undefined && typeof obj.configDir !== 'string' || obj.stateDir !== undefined && typeof obj.stateDir !== 'string')
        throw fail('Invalid model configuration');
      config = obj;
    }
  } catch { configError = 'Could not read AI model settings from edit.json; check the file and restart Edwin.'; }
  const brainTokens = [brainTokenPath(false), brainTokenPath(true)].filter((p): p is string => !!p);
  const protectedRoots = [H.STATE_DIR, config.stateDir, credentialDir, ...brainTokens, '~/.ssh', '~/.config/systemd', '~/.local/share/systemd', ...(config.refusePaths ?? [])]
    .filter((p): p is string => !!p).flatMap(p => [H.resolve(p), H.truename(p)]);
  const protectedFile = (file: string) => protectedRoots.some(root => file === root || relative(file, root) !== null ||
    N.windows() && file.toLowerCase() === root.toLowerCase());
  const protectedStateFile = (file: string) => protectedFile(file) || brainTokens.some(token => N.sameFile(file, token));
  installStandaloneHistory(protectedStateFile);
  installStandaloneAnchors(protectedStateFile);
  installStandaloneBoard(notes, protectedStateFile);
  const brainMemory: AiOwner['brainMemory'] = {
    cancellation() {
      const signal = new AbortRound();
      return { signal, abort: () => signal.abort(new Aborted()) };
    },
    plan: installBrainHttpMemory(op => {
      const setting = L.get('brain-program');
      const prefix = setting === false ? ['brain'] : typeof setting === 'string' ? [setting] : L.arr(setting);
      const connection = brainConnection(prefix);
      if (!connection) throw fail('Reviewed Brain memory needs standard Brain CLI configuration with HTTPS or loopback HTTP');
      const tags = op === 'add' ? L.arr(L.get('brain-note-tags')) : [];
      if (tags.some(tag => typeof tag !== 'string')) throw fail('Set brain-note-tags to a list of tag strings');
      const seconds = L.get('brain-timeout');
      if (typeof seconds !== 'number' || !(seconds > 0 && seconds <= 3600)) throw fail('Set brain-timeout to a positive number of seconds');
      return { ...connection, tags: tags as string[], timeout: Math.max(1, Math.round(seconds * 1000)) };
    }, open),
  };
  if (config.configDir && H.env('EDWIND_CONFIG')) {
    const dir = H.resolve(config.configDir);
    Ed.host.userConfig = name => /^[a-zA-Z0-9_.-]+\.scm$/.test(name) ? Ed.host.readFile?.(H.join(dir, name)) ?? null : null;
  }
  const readCredential = (name: string) => {
    if (!credentialDir || !/^[a-z0-9-]{1,32}$/.test(name)) return null;
    try { return readText(H.join(credentialDir, name), 64 * 1024)?.trim() || null; }
    catch { return null; }
  };
  installStandaloneProjector(notes, config.brain, config.models, config.stateDir, readCredential);
  const projectionCredential = brainProjectionCredential(config.brain);
  const models = new ProviderModels({
    byteLength, readCredential: name => name === projectionCredential ? null : readCredential(name), open,
    parseUrl(url) {
      const u = N.aiHttpUrl(url);
      return u && { ...u, href: u.url, host: u.hostname + (u.port ? ':' + u.port : ''), hash: '', username: '', password: '' };
    },
    async sleep(ms, signal) {
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const abort = () => { clearTimeout(timer); try { signal.throwIfAborted(); } catch (e) { reject(e); } };
        const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
        signal.addEventListener('abort', abort, { once: true });
      });
    },
    error: (kind, message, irritants = []) => new S.SchemeError(kind, message, irritants),
  }, globalThis.EdAIBackends, S.NIL);
  globalThis.EdAIBackends.useHost(models.host);
  if (!configError) {
    try { models.configure(config.models ?? {}); }
    catch { configError = 'Could not load models from edit.json; check the model settings and restart Edwin.'; }
  }

  const commands = new Map<string, Parameters<AiOwner['defineCommand']>[1]>();
  const handlers = new Map<string, Parameters<AiOwner['onMessage']>[1]>();
  const disconnects: Array<Parameters<AiOwner['onDisconnect']>[0]> = [];
  const fileBuffers = new WeakMap<EdBuffer, AiBuffer>(), byId = new Map<string, EdBuffer>();
  const clients = new WeakMap<EdFrame, AiClient>();
  const frames = new WeakMap<AiClient, AiFrame>();
  const fileBuffer = (b: EdBuffer) => !!b.file && absolute(b.file) && !Ed.hooks.remoteFiles?.isPath(b.file) && !b.shared;
  function ofEd(b: EdBuffer): AiBuffer | null {
    if (!fileBuffer(b) && byId.get(`name:${b.name}`) !== b) return null;
    let ref = fileBuffers.get(b);
    if (!ref) {
      ref = { id: String(b.id), ed: b, get file() { return b.file; }, get ver() { return b.ver; }, get readOnly() { return b.readOnly; } };
      fileBuffers.set(b, ref); byId.set(ref.id, b);
    }
    return ref;
  }
  const live = (id: string) => {
    const b = byId.get(id);
    return b && E.buffers.includes(b) ? b : null;
  };
  function clientFor(frame: EdFrame | null): AiClient | null {
    if (!frame || !E.frames.includes(frame)) return null;
    const existing = clients.get(frame);
    if (existing) return existing;
    const listeners = new Set<() => void>();
    const client: AiClient = {
      kind: 'frame', device: 'standalone', get closed() { return !E.frames.includes(frame); },
      buffers: { has: ref => live(ref.id) === ref.ed && ofEd(ref.ed) === ref },
      send(message: WireMessage) {
        if (client.closed) return;
        if (message.t === 'ai.inline') globalThis.EdInline?.localMessage(message, frame);
        else if (message.t === 'msg' && typeof message.text === 'string') {
          if (E.frame === frame) Ed.message(message.text);
          else frame.echo = message.text;
          Ed.scheduleRender();
        }
      },
    };
    clients.set(frame, client);
    frames.set(client, { id: frame.id, get closed() { return client.closed; }, client,
      onClose(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; } });
    const off = Ed.onFrameEvent(ev => {
      if (ev.frame !== frame || !client.closed) return;
      off();
      for (const fn of listeners) fn();
      listeners.clear();
      for (const fn of disconnects) fn(client);
    });
    return client;
  }

  let current: AiThread | null = null;
  function spawn(body: (thread: AiThread) => SchemeGen, opts: AiThreadOptions, command = false, typed: string | null = null): AiThread {
    const client = opts.client ?? null, frame = client ? frames.get(client)! : null;
    const writer = opts.by?.kind === 'agent' ? `agent:${opts.by.agent}` : null;
    const ts = new S.ThreadState(opts.name ?? 'AI');
    ts.canSuspend = true;
    let buffer = opts.buffer ?? E.current, done = false, pending: { error: SchemeValue } | undefined;
    let cancelWait: ((value: { error: SchemeValue }) => void) | undefined;
    const result = Promise.withResolvers<SchemeValue>();
    const thread: AiThread = {
      client, frame, rid: null, ts, done: result.promise, ask: null,
      takePromptedText(text) {
        if (!frame || frame.closed || typed !== text) return false;
        typed = null; return true;
      },
      kill() { return thread.interrupt(new Aborted()); },
      interrupt(error) {
        if (done || ts.unwinding) return false;
        if (cancelWait) cancelWait({ error }); else pending = { error };
        return true;
      },
    };
    const retire = frame?.onClose(() => thread.interrupt(new S.SchemeError('quit', 'The calling editor frame closed', [])));
    void result.promise.catch(() => {});
    void (async () => {
      await Promise.resolve();
      const gen = body(thread);
      let resume: { value: SchemeValue } | { error: SchemeValue } = { value: undefined };
      const advance = () => 'error' in resume ? gen.throw(resume.error) : gen.next(resume.value);
      try {
        for (;;) {
          if (pending) { resume = pending; pending = undefined; }
          const previousThread = S.switchTo(ts), previous = current, oldBuffer = E.current;
          if (!command && E.buffers.includes(buffer)) E.current = buffer;
          current = thread;
          let step: IteratorResult<SchemeValue, SchemeValue>;
          try {
            L.resetOps();
            step = writer ? Ed.withOrigin(writer, advance) : advance();
          } finally {
            if (!command) { buffer = E.current; E.current = oldBuffer; }
            current = previous;
            S.switchTo(previousThread);
            if (!command) Ed.scheduleRender();
          }
          if (step.done) { result.resolve(step.value); return; }
          if (step.value !== S.PREEMPT && !(step.value instanceof S.Block)) throw fail('Unexpected suspension in an AI job');
          const wait = step.value === S.PREEMPT ? delay(0) : step.value.promise;
          const interrupted = Promise.withResolvers<{ error: SchemeValue }>();
          cancelWait = interrupted.resolve;
          resume = await Promise.race([interrupted.promise, Promise.resolve(wait).then(value => ({ value }), error => ({ error }))]);
          cancelWait = undefined;
        }
      } catch (e) { result.reject(e); }
      finally { done = true; retire?.(); }
    })();
    return thread;
  }

  installStandaloneProcesses({
    get current() { return current; },
    spawn: (body, opts) => spawn(body, opts),
  });

  const owner: AiOwner = {
    Ed, L, log, sha256: N.aiSha256, randomUUID: () => crypto.randomUUID(),
    isLoopback: url => models.isLoopback(url),
    recipient(endpoint) { const u = N.aiHttpUrl(endpoint); return u ? u.origin + u.pathname : null; },
    brainMemory,
    threads: {
      get current() { return current; }, spawn,
      *askReview(thread, kind, prompt, preview) {
        const frame = E.frame;
        if (!frame || thread.frame?.id !== frame.id || thread.frame.closed) return { review: true, approved: false };
        const cancel: EdPromptCancel = { cancelled: false, onCancel: null };
        thread.ask = cancel;
        try { return yield new S.Block(Ed.hooks.aiReview!(kind, prompt, preview, cancel), 'AI review'); }
        finally { thread.ask = null; cancel.cancelled = true; cancel.onCancel?.(); }
      },
    },
    files: {
      identity, relative, absolute, config: configFile, resolve: H.resolve, canonical: H.truename,
      protected: protectedFile,
      checkNamed(file) {
        // Credential files can be hard-linked out of their directory. Match by identity too.
        for (const token of brainTokens) if (N.sameFile(file, token)) throw fail('Protected AI source');
        if (credentialDir) for (const name of models.credentials.keys())
          if (N.sameFile(file, H.join(credentialDir, name))) throw fail('Protected AI source');
      },
    },
    buffers: {
      ofEd, live: id => { const b = live(id); return b ? ofEd(b) : null; },
      createChat(id, name, text) {
        const b = Ed.getBufferCreate(name);
        b.mode = 'special-mode'; b.text = text; b.modified = false; b.readOnly = true;
        byId.set(id, b);
        return b;
      },
      editChat(b, at, remove, text) {
        Ed.applyOps(b, [[at, b.rope.slice(at, at + remove), text]], 'ai-chat');
        b.modified = false;
        Ed.scheduleRender();
      },
      mayExport: (_client, b) => E.current === b,
      onKilled(fn) {
        const prev = Ed.hooks.bufferKilled;
        Ed.hooks.bufferKilled = b => {
          prev?.(b);
          byId.delete(`name:${b.name}`); byId.delete(String(b.id));
          fn(b);
        };
      },
      flush: () => null, // A standalone view has no shared journal to flush.
    },
    defineCommand: (name, fn) => { commands.set(name, fn); },
    onMessage: (name, fn) => { handlers.set(name, fn); },
    onDisconnect: fn => { disconnects.push(fn); }, conditionOf,
  };
  const gate = new Gate(MAX_CONCURRENT);
  const normalized = (value: SchemeValue) => value instanceof S.Sym ? value.name : value;
  function* round(run: (signal: AbortRound, deadline: number) => AsyncGenerator<RoundDelta | typeof ROUND_RECEIVE, RoundResult>,
      beginReceive: () => Generator<SchemeValue, void, SchemeValue>, timeout: number): Generator<SchemeValue, RoundResult, SchemeValue> {
    const ticket = gate.acquire(), abort = new AbortRound();
    const deadline = Date.now() + timeout;
    const timer = setTimeout(() => abort.abort(new S.SchemeError('timeout', 'AI request passed its deadline', [])), timeout);
    let stream: ReturnType<typeof run> | undefined;
    try {
      yield new S.Block(ticket.promise, 'a model slot');
      abort.throwIfAborted();
      stream = run(abort, deadline);
      for (;;) {
        const next = yield new S.Block(stream.next(), 'AI model response');
        abort.throwIfAborted();
        if (next.done) return next.value;
        if (next.value === ROUND_RECEIVE) yield* beginReceive();
        else yield next.value;
      }
    } finally {
      clearTimeout(timer); abort.abort(new Aborted());
      void stream?.return(undefined!).catch(() => {});
      ticket.cancel();
    }
  }
  const sharedModels: AiModels = {
    backendNamed: (b, who) => models.backendNamed(normalized(b), who),
    infillBackend: b => models.infillBackend(normalized(b)),
    resolve: (b, tier, model) => models.resolve(b, tier, model),
    *singleRoundG(b, req, checkSend, receive) {
      return yield* round((signal, deadline) => models.singleRound(b, req, { signal, deadline, checkSend }), receive, REQUEST_DEADLINE_MS);
    },
    *infillG(b, req, checkSend, receive) {
      return yield* round((signal, deadline) => models.infill(b, req, { signal, deadline, checkSend }), receive, INFILL_DEADLINE_MS);
    },
  };
  const boundary = installAi(owner, sharedModels);
  const currentBackend = () => {
    const value = models.backends.get(String(normalized(L.get('gptel-backend'))));
    if (value && value.adapter !== 'llama-infill') return value;
    for (const b of models.backends.values()) if (b.adapter !== 'llama-infill') return b;
    throw fail(configError || 'No chat backend configured. See docs/ai-backends.md.');
  };
  const credential = (value: SchemeValue) => models.credential(S.str(value, 'credential'));
  L.D('credential', 'name', 'An origin-bound handle to a configured model credential, never its value.', ([value]: SchemeValue[]) => credential(value));
  L.D('credential-names', '', 'The configured model credential names.', () => S.listOf([...models.credentials.keys()]));
  L.D('%current-backend', '', 'The backend gptel-backend names, or a configured default.', currentBackend);
  L.D('%backend', 'name-or-backend', 'Resolve a named chat backend.', ([b]: SchemeValue[]) => sharedModels.backendNamed(b));
  L.D('%backend-info', 'name-or-backend', 'Describe a configured model backend.', ([b]: SchemeValue[]) => jsonToScheme(S, models.backendInfo(sharedModels.backendNamed(b))));
  L.D('%backend-usable?', 'name-or-backend', 'Whether a configured model backend can be used.', ([b]: SchemeValue[]) => models.usable(sharedModels.backendNamed(b)));
  L.D('%gptel-note-buffer?', 'buffer', 'Whether BUFFER is a GPTel chat under the notes directory.', ([b]: SchemeValue[]) =>
    L.call('gptel-chat-buffer?', [b, H.truename(H.env('EDWIN_NOTES_DIR') || H.join(H.HOME, 'notes'))]));
  const first = [...models.backends.values()].find(b => b.adapter !== 'llama-infill');
  if (first) L.set('gptel-backend', first.name);
  installGptel(owner, sharedModels, boundary);
  for (const name of ['models.scm', 'gptel.scm', 'ai-agent.scm']) L.evalText(N.shippedConfig(name)!);
  Ed.hooks.localAi = {
    async call(cmd, args, buffer) {
      try {
        const call = commands.get(cmd), client = clientFor(E.frame);
        if (!call || !client) throw fail('This AI command is unavailable in this frame');
        return await call(client, args, {}, buffer ? ofEd(buffer)?.id : undefined);
      } catch (e) { return { error: conditionOf(e) }; }
    },
    buffer: live, fileBuffer,
    cancel(ticket, frame) {
      const client = clients.get(frame);
      if (client) handlers.get('ai-inline-cancel')?.(client, { t: 'ai-inline-cancel', ticket });
    },
    run(proc, args, typed) {
      const client = clientFor(E.frame) ?? undefined;
      return spawn(() => S.applyG(proc, args), { client, name: L.cmdName(proc), buffer: E.current }, true, typed).done;
    },
  };
  return configError;
}

// Use the same legacy source policy and provider as ai-request; the Scheme wrapper owns UI callbacks and markers.
function installGptel(owner: AiOwner, models: AiModels, boundary: ReturnType<typeof installAi>) {
  const { Ed, L, threads } = owner, { S } = L;
  const fields = (value: SchemeValue) => Object.fromEntries(S.arr(value).map((p: SchemeValue) => [p.car.name, p.cdr]));
  const running = new WeakMap<EdBuffer, EdJob<SchemeValue>>();
  const stats: { at: number; input: number; output: number; error: boolean }[] = [];
  function start(backend: Backend, options: SchemeValue, onText: SchemeValue, finish: SchemeValue, fail: SchemeValue, marker?: EdMarker) {
    const b = models.backendNamed(backend, 'gptel'), request = fields(options), principal = threads.current;
    const messages = typeof request.prompt === 'string' ? [{ role: 'user', content: request.prompt, source: request.source }]
      : S.arr(request.messages ?? S.NIL).map((m: SchemeValue) => fields(m));
    if (request.system) messages.push({ role: 'system', content: request.system });
    const { model, tier } = models.resolve(b, request.tier, request.model);
    const target = marker?.buffer ?? Ed.E.current;
    const job = Ed.jobs.start({ name: `gptel ${b.name}`, kind: 'ai', owner: target }, async (ctx: EdJobContext) => {
      const thread = threads.spawn(function* () {
        let usage = { input: 0, output: 0 }, ok = false;
        const check = () => ctx.throwIfCancelled();
        try {
          const prepared = yield* boundary.prepareLegacy(principal, b, messages, {
            project: request.project, check, progress: message => ctx.progress({ message }),
          });
          const stream = models.singleRoundG(b, { model, tier, caller: 'gptel', tools: [], messages: prepared.messages,
            maxTokens: request['max-tokens'], temperature: request.temperature, effort: request.effort }, prepared.recheck,
            function* () { yield* boundary.finishLegacy(prepared, 'sent', check); });
          let text = '', result: RoundResult;
          try {
            let value: SchemeValue;
            for (;;) {
              let step: IteratorResult<SchemeValue, RoundResult>;
              try { step = stream.next(value); }
              catch (e) { throw e; }
              if (step.done) { result = step.value; break; }
              if (step.value instanceof S.Block) {
                try { value = yield step.value; }
                catch (e) { stream.throw(e); throw e; }
              } else {
                const delta = step.value.text;
                text += delta; ctx.write(delta);
                if (onText) yield* S.applyG(onText, [text]);
                value = undefined;
              }
            }
          } finally { stream.return(undefined!); }
          usage = result.usage ?? usage;
          ok = true;
          const answer = jsonToScheme(S, { text, model, tier, truncated: result.reason === 'length', 'input-tokens': usage.input, 'output-tokens': usage.output, rounds: 1 });
          if (finish) yield* S.applyG(finish, [answer]);
          return answer;
        } catch (e) {
          if (fail && !(e instanceof Aborted || e instanceof S.Interrupt || e instanceof S.Unwind)) yield* S.applyG(fail, [e]);
          throw e;
        } finally {
          stats.push({ at: Date.now(), ...usage, error: !ok });
          if (stats.length > 1024) stats.shift();
        }
      }, { name: `gptel ${b.name}`, buffer: target });
      ctx.onCancel(() => { thread.kill(); return thread.done.then(() => {}, () => {}); });
      return await thread.done;
    });
    running.set(target, job);
    const release = () => { if (running.get(target) === job) running.delete(target); marker?.release(); };
    void job.promise.then(release, release);
    return job;
  }
  L.D('%gptel-running?', 'buffer', 'Whether GPTel is running in BUFFER.', ([b]: SchemeValue[]) => running.has(b));
  L.D('%gptel-abort', 'buffer', 'Cancel the GPTel request running in BUFFER.', ([b]: SchemeValue[]) => {
    const job = running.get(b); if (!job) return false;
    job.cancel(); return true;
  });
  L.D('%model-stream', 'backend request on-text on-done on-error [marker]', 'Start a guarded GPTel job.',
    ([b, req, delta, done, fail, marker]: SchemeValue[]) => start(b, req, delta, done, fail, marker || undefined));
  const wait = L.D('%model-request', 'backend request [on-text]', 'Run a guarded GPTel job and return its result.', () => {
    throw new S.SchemeError('cannot-block', 'GPTel cannot wait here', []);
  });
  wait.gen = function* ([b, req, delta]: SchemeValue[]) {
    return yield new S.Block(start(b, req, delta, false, false).promise, 'GPTel reply');
  };
  L.D('%model-usage', '[days]', 'Model usage recorded this session.', ([days = 30]: SchemeValue[]) => {
    const since = Date.now() - Number(days) * 86_400_000;
    const sum = { days, requests: 0, errors: 0, 'input-tokens': 0, 'output-tokens': 0 };
    for (const row of stats) if (row.at >= since) {
      sum.requests++; if (row.error) sum.errors++;
      sum['input-tokens'] += row.input; sum['output-tokens'] += row.output;
    }
    return jsonToScheme(S, sum);
  });
}

Object.assign(globalThis, { EdNativeAi: { install } });
