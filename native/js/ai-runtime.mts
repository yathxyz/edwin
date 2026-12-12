// The native frame owns its AI jobs. It calls the shared owner directly, not through sync or a socket.
import { installAi } from '../../server/ai.mts';
import { installBrainHttpMemory } from '../../server/ai-brain-memory.mts';
import { installAiExternal } from '../../server/ai-external.mts';
import { byteLength } from '../../server/ai-owner.mts';
import type { AiBuffer, AiClient, AiFrame, AiModels, AiOwner, AiThread, AiThreadOptions } from '../../server/ai-owner.mts';
import { DEFAULT_BACKEND, DEFAULT_TIERS, Gate, INFILL_DEADLINE_MS, isChatBackend, isLoopbackHost, MAX_CONCURRENT, ProviderModels, RoundDelta } from '../../server/ai-models.mts';
import type { ModelHttpResponse, ModelURL } from '../../server/ai-models.mts';
import type { Backend, RoundResult } from '../../server/ai-models.mts';
import { defineModelAccounting, driveModelRoundG, legacyModelCaller, ModelAccounting } from '../../server/ai-model-accounting.mts';
import { installSchemeHttp } from '../../server/scheme-http.mts';
import type { SchemeHttpHop } from '../../server/scheme-http.mts';
import { Aborted, jsonToScheme } from '../../server/scheme-values.mts';
import type { WireMessage } from '../../server/proto.mts';
import type { SchemeGen } from '../../server/threads.mts';
import { merge3 } from '../../src/disk-merge.mts';
import { TAG } from '../../src/note-projector.mts';
import { installStandaloneAnchors } from './anchors-runtime.mts';
import { installStandaloneAgentHub } from './agent-hub-runtime.mts';
import { standaloneExternal } from './ai-external-runtime.mts';
import { installStandaloneBoard } from './board-runtime.mts';
import { installStandaloneHistory } from './history-runtime.mts';
import { installStandaloneImage } from './image-runtime.mts';
import { installStandaloneNotes } from './notes-runtime.mts';
import { standaloneUsageStorage } from './model-usage-storage.mts';
import { installStandalonePi, standalonePiStorage } from './pi-runtime.mts';
import { installStandaloneProcesses } from './process-runtime.mts';
import { brainProjectionCredential, installStandaloneProjector } from './projector-runtime.mts';

type NativeUrl = { url: string; protocol: string; hostname: string; port: string; origin: string; pathname: string; search: string };
type HttpEvent = { status?: number; headers?: Record<string, string>; chunk?: Uint8Array; done?: boolean; error?: boolean };
interface AiNatives extends EdNatives {
  aiHttpUrl(url: string): NativeUrl | null;
  aiHttpStart(url: string, method: string, headers: Record<string, string>, body: string, deadlineMs: number, maxBytes: number,
    allowCleartext?: boolean): number;
  aiHttpPoll(id: number): HttpEvent | null;
  aiHttpCancel(id: number): void;
  decodeUtf8(bytes: Uint8Array, normalize?: boolean, replaceMalformed?: boolean): string | null;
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

function parseNativeHttpUrl(raw: string, fragments = false): ModelURL | null {
  const at = fragments ? raw.indexOf('#') : -1;
  const u = N.aiHttpUrl(at === -1 ? raw : raw.slice(0, at));
  const hash = at === -1 ? '' : raw.slice(at);
  return u && { ...u, href: u.url + hash, host: u.hostname + (u.port ? ':' + u.port : ''), hash, username: '', password: '' };
}

function openHttp(S: typeof L.S, replaceMalformed = false, allowCleartext = false): (request: SchemeHttpHop) => Promise<ModelHttpResponse> {
  const fail = () => new S.SchemeError('http-error', 'AI model transport failed', []);
  return async ({ url, method, headers, body, deadline, maxBytes, signal }) => {
    signal.throwIfAborted();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new S.SchemeError('timeout', 'AI request passed its deadline', []);
    // :timeout 0 disables the Scheme deadline, not the native hop's hard upper bound.
    const id = N.aiHttpStart(url, method, headers, body ?? '', Math.min(remaining, 24 * 60 * 60 * 1000), maxBytes, allowCleartext);
    let closed = false, ended = false, tail: Uint8Array | undefined;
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
        if (ended) return null;
        try {
          for (;;) {
            const item = await event();
            if (item.done) {
              ended = true; cancel();
              if (!tail) return null;
              if (!replaceMalformed) throw fail();
              return N.decodeUtf8(tail, false, true);
            }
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
              const start = bytes[i];
              const width = start >= 0xc2 && start <= 0xdf ? 2 : start >= 0xe0 && start <= 0xef ? 3 : start >= 0xf0 && start <= 0xf4 ? 4 : 1;
              if (bytes.length - i < width) { tail = bytes.slice(i); bytes = bytes.subarray(0, i); }
            }
            if (!bytes.length) continue;
            const text = N.decodeUtf8(bytes, false, replaceMalformed);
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
    if (!url || !file || H.isAgentCredential(file) || url.protocol !== 'https:' && !isLoopbackHost(url.hostname)) return null;
    let token: string | undefined;
    try { token = readText(file, 64 * 1024)?.trim(); } catch { /* Report only the error category. */ }
    if (!token || !/^[!-~]+$/.test(token)) throw fail('Brain token file is not readable or is invalid');
    return { recipient: url.origin + url.pathname.replace(/\/+$/, ''), credential: file, token, fixedLoopback: isLoopbackHost(url.hostname) };
  };
  // One bounded, non-redirecting HTTP identity per visit/save. Neither the origin
  // nor the credential can be supplied by a request or changed between pages.
  const brainJson = (prefix: readonly unknown[]) => {
    const connection = brainConnection(prefix);
    if (!connection) return undefined;
    const headers = { authorization: `Bearer ${connection.token}` };
    const timeout = Number(L.get('brain-timeout'));
    const deadline = Date.now() + (timeout > 0 && timeout <= 3600 ? timeout * 1000 : 15_000);
    const signal = new AbortRound();
    return async (route: string, method: 'GET' | 'POST' | 'PATCH' = 'GET', body?: string) => {
      const reply = await open({ url: `${connection.recipient}/v1/${route}`, method,
        headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json', 'x-brain-session': 'edwin' },
        body, deadline, maxBytes: 4 * 1024 * 1024, fixedLoopback: connection.fixedLoopback, signal });
      try {
        if (reply.status < 200 || reply.status >= 300) return { status: reply.status };
        let json = '', chunk;
        while ((chunk = await reply.next()) !== null) json += chunk;
        return { status: reply.status, value: JSON.parse(json) as unknown };
      } finally { reply.cancel(); }
    };
  };
  Ed.hooks.brainTaskPages = prefix => {
    // The stock CLI has no --offset.
    const ask = brainJson(prefix);
    if (!ask) return undefined;
    return async (limit, offset) => {
      try {
        const reply = await ask(`tasks?state=open&limit=${limit}&offset=${offset}`);
        if (reply.status !== 200) throw fail(`Brain returned HTTP ${reply.status} when reading open tasks`);
        return reply.value;
      } catch (e) {
        if (e instanceof SyntaxError) throw fail('Brain returned invalid task JSON');
        if (e instanceof S.SchemeError && e.kind === 'user-error') throw e;
        throw fail('Brain could not be reached while reading open tasks');
      }
    };
  };
  Ed.hooks.brainJournal = prefix => {
    const ask = brainJson(prefix);
    if (!ask) return undefined;
    const error = (report: string, condition = 'brain-refused', unknownOutcome = false) => ({ error: { condition, report, unknownOutcome } });
    const invalid = () => error('Invalid Brain journal request.', 'wrong-type-argument');
    const day = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
    const controls = /[\x00-\x1f\x7f]/;
    const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
    let cleared: Set<string> | undefined;
    return async (op, args) => {
      let route: string, body: string | undefined;
      let payload: Record<string, unknown> | undefined;
      try {
        switch (op) {
          case 'brain-journal-list': {
            if (!object(args) || Object.hasOwn(args, 'scope') || !day(args.date)) return invalid();
            route = `journal?date=${args.date}`;
            if (args.to !== undefined) {
              if (!day(args.to) || args.to < args.date) return invalid();
              route += `&to=${args.to}`;
            }
            if (args.tz !== undefined) {
              if (typeof args.tz !== 'string' || !args.tz || args.tz.length > 255) return invalid();
              route += `&tz=${encodeURIComponent(args.tz)}`;
            }
            if (args.limit !== undefined) {
              if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 200) return invalid();
              route += `&limit=${args.limit}`;
            }
            if (args.after !== undefined) {
              if (typeof args.after !== 'string' || !args.after || args.after.length > 8192 || controls.test(args.after)) return invalid();
              route += `&after=${encodeURIComponent(args.after)}`;
            }
            break;
          }
          case 'brain-titles':
            if (!object(args) || typeof args.q !== 'string' || !Number.isInteger(args.limit) || Number(args.limit) < 1 || Number(args.limit) > 200) return invalid();
            route = `titles?q=${encodeURIComponent(args.q)}&limit=${args.limit}`; break;
          case 'brain-node':
          case 'brain-journal-node':
            if (typeof args !== 'string' || !args.trim() || args.length > 300 || controls.test(args) || args === '.' || args === '..') return invalid();
            route = `nodes/${encodeURIComponent(args)}`; break;
          case 'brain-journal-whoami':
            cleared = undefined; route = 'whoami'; break;
          case 'brain-journal-add': {
            if (!object(args) || Object.hasOwn(args, 'scope') || !day(args.date) || typeof args.tz !== 'string' ||
                !args.tz.trim() || args.tz.length > 255 || typeof args.body !== 'string' || !args.body.trim() || args.body.includes('\0')) return invalid();
            const tag = args.hiding_tag;
            if (tag !== false && (typeof tag !== 'string' || !TAG.test(tag) || controls.test(tag))) return invalid();
            if (tag !== false && !cleared?.has(tag)) return error('The journal writer is not cleared for this hiding tag. No entry was created.');
            cleared = undefined;
            payload = { date: args.date, tz: args.tz, body: args.body, tags: tag === false || tag === 'journal' ? ['journal'] : ['journal', tag] };
            route = 'journal'; break;
          }
          case 'brain-journal-copy': {
            if (!object(args) || (args.kind !== 'note' && args.kind !== 'task') || !object(args.fields)) return invalid();
            const fields = args.fields, note = args.kind === 'note', tags = fields.tags;
            const allowed = note ? ['title', 'body', 'tags'] : ['title', 'body', 'tags', 'state', 'priority', 'due', 'scheduled', 'recur', 'waiting_on'];
            if (!Object.keys(fields).every(k => allowed.includes(k)) || typeof fields.title !== 'string' || !fields.title.trim()
              || (note || fields.body !== undefined) && typeof fields.body !== 'string'
              || !Array.isArray(tags) || !tags.every(t => typeof t === 'string')
              || !Array.isArray(args.required_tags) || !args.required_tags.every(t => typeof t === 'string' && TAG.test(t) && tags.includes(t) && cleared?.has(t)))
              return invalid();
            cleared = undefined;
            if (note) {
              const defaults = L.S.arr(L.get('brain-note-tags'));
              if (!defaults.every(t => typeof t === 'string')) return invalid();
              payload = { ...fields, kind: 'note', tags: [...new Set([...defaults, ...tags])] };
            } else payload = fields;
            route = note ? 'nodes' : 'tasks'; break;
          }
          case 'brain-note-set':
            if (!object(args) || Object.hasOwn(args, 'scope') || typeof args.id !== 'string' ||
                !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(args.id) || !Number.isSafeInteger(args.expect_revision) ||
                typeof args.body !== 'string') return invalid();
            payload = { body: args.body, expect_revision: args.expect_revision };
            route = `nodes/${args.id}`; break;
          default: return invalid();
        }
        if (payload) {
          if (typeof payload.body === 'string' && payload.body.length > 4 * 1024 * 1024) return error('Brain journal request exceeds 4 MiB.');
          body = JSON.stringify(payload);
          if (byteLength(body) > 4 * 1024 * 1024) return error('Brain journal request exceeds 4 MiB.');
        }
        const { status, value } = await ask(route, op === 'brain-note-set' ? 'PATCH' : body === undefined ? 'GET' : 'POST', body);
        if (status === 409 && op === 'brain-note-set') return error('Brain note changed since it was opened.', 'brain-note-conflict');
        if (status === 404 && (op === 'brain-journal-list' || op === 'brain-journal-add')) return error('This Brain has no journal yet');
        if (status < 200 || status >= 300) return error(`Brain refused the journal request (HTTP ${status}).`,
          status >= 500 ? 'brain-unavailable' : 'brain-refused', body !== undefined && status >= 500);
        if (op === 'brain-journal-whoami') {
          if (!object(value) || !object(value.hiding) || !Object.values(value.hiding).every(v => typeof v === 'string'))
            return error('Brain did not report this journal writer’s hiding tags.');
          cleared = new Set(Object.keys(value.hiding));
          return { value: { hiding: value.hiding } };
        }
        return { value };
      } catch {
        // Network errors, malformed replies and server error pages must never echo private text.
        return error('Could not complete the Brain journal request.', 'brain-unavailable', body !== undefined);
      }
    };
  };
  let config: { agentHub?: unknown; host?: string; models?: unknown; brain?: unknown; configDir?: string; stateDir?: string; refusePaths?: string[] } = {};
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
  installStandaloneAgentHub(config.agentHub, config.stateDir, config.host ?? H.env('HOSTNAME') ?? H.env('COMPUTERNAME') ?? undefined,
    raw => N.aiHttpUrl(raw), allowCleartext => {
      const openHub = openHttp(S, true, allowCleartext);
      return { open(url, method, headers, body, { stream, timeoutMs, maxBytes }) {
        const signal = new AbortRound();
        // The owner sets the shorter SSE handshake and event limits. These cap one native hop.
        const deadline = Date.now() + (stream ? 24 * 60 * 60 * 1000 : timeoutMs);
        const response = openHub({ url, method, headers, body, signal, deadline, fixedLoopback: false,
          maxBytes: stream ? 256 * 1024 * 1024 : maxBytes });
        return { response, cancel: () => signal.abort(new Aborted()) };
      } };
    });
  const brainTokens = [brainTokenPath(false), brainTokenPath(true)].filter((p): p is string => !!p);
  const resolvedRoots = (paths: (string | null | undefined)[]) => paths
    .filter((p): p is string => !!p).flatMap(p => [H.resolve(p), H.truename(p)]);
  const privateRoots = resolvedRoots([credentialDir, ...brainTokens, '~/.ssh', '~/.config/systemd',
    '~/.local/share/systemd', ...(config.refusePaths ?? [])]);
  const protectedRoots = [...privateRoots, ...resolvedRoots([H.STATE_DIR, config.stateDir])];
  const underProtected = (file: string, roots: string[]) => roots.some(root => file === root || relative(file, root) !== null ||
    N.windows() && file.toLowerCase() === root.toLowerCase());
  const protectedFile = (file: string) => underProtected(file, protectedRoots) || H.isAgentCredential(file);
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
  const configDir = config.configDir && H.env('EDWIND_CONFIG') ? H.resolve(config.configDir) : H.CONFIG_DIR;
  if (configDir !== H.CONFIG_DIR) {
    Ed.host.userConfig = name => /^[a-zA-Z0-9_.-]+\.scm$/.test(name) ? Ed.host.readFile?.(H.join(configDir, name)) ?? null : null;
  }
  const readCredential = (name: string) => {
    if (!credentialDir || !/^[a-z0-9-]{1,32}$/.test(name)) return null;
    const file = H.join(credentialDir, name);
    if (H.isAgentCredential(file)) return null;
    try { return readText(file, 64 * 1024)?.trim() || null; }
    catch { return null; }
  };
  installStandaloneProjector(notes, config.brain, config.models, config.stateDir, readCredential);
  const projectionCredential = brainProjectionCredential(config.brain);
  const readModelCredential = (name: string) => name === projectionCredential ? null : readCredential(name);
  const models = new ProviderModels({
    byteLength, readCredential: readModelCredential, open,
    parseUrl: parseNativeHttpUrl,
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
        Ed.cancelLifecycleTask(ts);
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
            if (command) ts.sliceEnd = performance.now() + 8;
            step = writer ? Ed.withOrigin(writer, advance) : advance();
          } finally {
            if (!command) { buffer = E.current; E.current = oldBuffer; }
            current = previous;
            S.switchTo(previousThread);
            if (!command) Ed.scheduleRender();
          }
          if (step.done) { result.resolve(step.value); return; }
          if (step.value !== S.PREEMPT && !(step.value instanceof S.Block)) throw fail('Unexpected suspension in an AI job');
          if (step.value === S.PREEMPT && command) {
            await Ed.yieldCommand();
            // External interruption takes priority. Don't consume a key for a resume it supersedes.
            if (!pending) {
              const error = Ed.takeCommandInterrupt(ts);
              resume = error ? { error } : { value: undefined };
            }
            continue;
          }
          const wait = step.value === S.PREEMPT ? delay(0) : step.value.promise;
          const interrupted = Promise.withResolvers<{ error: SchemeValue }>();
          cancelWait = interrupted.resolve;
          resume = await Promise.race([interrupted.promise, Promise.resolve(wait).then(value => ({ value }), error => ({ error }))]);
          cancelWait = undefined;
        }
      } catch (e) { result.reject(e); }
      finally { done = true; Ed.finishLifecycleTask(ts); retire?.(); }
    })();
    return thread;
  }

  installStandaloneProcesses({
    get current() { return current; },
    spawn: (body, opts) => spawn(body, opts),
  });
  const external = standaloneExternal();

  const owner: AiOwner = {
    Ed, L, log, sha256: N.aiSha256, randomUUID: () => crypto.randomUUID(),
    isLoopback: url => models.isLoopback(url),
    recipient(endpoint) { const u = N.aiHttpUrl(endpoint); return u ? u.origin + u.pathname : null; },
    brainMemory,
    installExternal: api => installAiExternal(owner, api, external),
    threads: {
      get current() { return current; }, spawn,
      *askReview(thread, kind, prompt, preview, launch) {
        const frame = E.frame;
        if (!frame || thread.frame?.id !== frame.id || thread.frame.closed) return { review: true, approved: false };
        const cancel: EdPromptCancel = { cancelled: false, onCancel: null };
        thread.ask = cancel;
        try {
          const review = kind === 'ai-launch' && launch
            ? external.review(launch, preview, cancel)
            : Ed.hooks.aiReview!(kind, prompt, preview, cancel);
          return yield new S.Block(review, 'AI review');
        }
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
  const stateRoot = H.resolve(config.stateDir || H.STATE_DIR);
  const piStorage = standalonePiStorage(owner, stateRoot, file => underProtected(file, privateRoots));
  owner.readPiChat = name => {
    try { return piStorage.importChat(name); }
    // The shared importer reports only public validation errors, never reader details.
    catch (e) { throw fail(e instanceof Error ? e.message : 'Cannot import that saved pi log'); }
  };
  const usagePathKey = N.windows() ? (path: string) => path.toLowerCase() : (path: string) => path;
  const usageTokenPaths = new Set(brainTokens.map(token => usagePathKey(H.resolve(token))));
  const accounting = new ModelAccounting(S, standaloneUsageStorage(stateRoot, file => {
    // A configured token must not become the usage ledger even if it does not exist yet.
    if (usageTokenPaths.has(usagePathKey(file))) throw fail('Protected AI source');
    owner.files.checkNamed(file);
  }), log);
  const normalized = (value: SchemeValue) => value instanceof S.Sym ? value.name : value;
  const sharedModels: AiModels = {
    backendNamed: (b, who) => models.backendNamed(normalized(b), who),
    infillBackend: b => models.infillBackend(normalized(b)),
    resolve: (b, tier, model) => models.resolve(b, tier, model),
    *singleRoundG(b, req, checkSend, receive) {
      const signal = new AbortRound();
      return yield* accounting.trackG(gate, b, req, error => signal.abort(error), (deadline, usage) =>
        driveModelRoundG(S, models.singleRound(b, req, { signal, deadline, checkSend, usage }), signal, receive), true);
    },
    *infillG(b, req, checkSend, receive) {
      const signal = new AbortRound();
      return yield* accounting.trackG(gate, b, req, error => signal.abort(error), deadline =>
        driveModelRoundG(S, models.infill(b, req, { signal, deadline, checkSend }), signal, receive), true, INFILL_DEADLINE_MS);
    },
  };
  const boundary = installAi(owner, sharedModels);
  const currentBackend = () => {
    const value = models.backends.get(String(normalized(L.get('gptel-backend'))));
    if (value && isChatBackend(value)) return value;
    const fallback = models.backends.get(DEFAULT_BACKEND);
    if (fallback && isChatBackend(fallback)) return fallback;
    const first = models.chatBackends().next().value;
    if (first) return first;
    throw fail(configError || 'No chat backend configured. See docs/ai-backends.md.');
  };
  installSchemeHttp(L, models, {
    parseUrl: url => parseNativeHttpUrl(url, true), byteLength, readCredential: readModelCredential, open: openHttp(S, true),
    cancellation() {
      const signal = new AbortRound();
      return { signal, abort: reason => signal.abort(reason) };
    },
  });
  L.D('%current-backend', '', 'The backend gptel-backend names, or a configured default.', currentBackend);
  L.D('%backend', 'name-or-backend', 'Resolve a named chat backend.', ([b]: SchemeValue[]) => sharedModels.backendNamed(b));
  L.D('%backend-info', 'name-or-backend', 'Describe a configured model backend.', ([b]: SchemeValue[]) => jsonToScheme(S, models.backendInfo(sharedModels.backendNamed(b))));
  L.D('%backend-usable?', 'name-or-backend', 'Whether a configured model backend can be used.', ([b]: SchemeValue[]) => models.usable(sharedModels.backendNamed(b)));
  L.D('%gptel-note-buffer?', 'buffer', 'Whether BUFFER is a GPTel chat under the notes directory.', ([b]: SchemeValue[]) =>
    L.call('gptel-chat-buffer?', [b, H.truename(H.env('EDWIN_NOTES_DIR') || H.join(H.HOME, 'notes'))]));
  const first = models.chatBackends().next().value;
  if (first) L.set('gptel-backend', first.name);
  L.defvar('gptel-tiers', jsonToScheme(S, models.backends.get(DEFAULT_BACKEND)?.tiers || DEFAULT_TIERS), 'Alist of tier name to model for the default backend (R12.6).');
  defineModelAccounting(S, accounting, (name, args, doc, fn) => L.D(name, args, doc, fn));
  installGptel(owner, sharedModels, boundary);
  installStandalonePi(owner, sharedModels, boundary, piStorage, notes);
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
  return configDir;
}

// Use the same legacy source policy and provider as ai-request; the Scheme wrapper owns UI callbacks and markers.
function installGptel(owner: AiOwner, models: AiModels, boundary: ReturnType<typeof installAi>) {
  const { Ed, L, threads } = owner, { S } = L;
  const fields = (value: SchemeValue) => Object.fromEntries(S.arr(value).map((p: SchemeValue) => [p.car.name, p.cdr]));
  const running = new WeakMap<EdBuffer, EdJob<SchemeValue>>();
  function start(backend: Backend, options: SchemeValue, onText: SchemeValue, finish: SchemeValue, fail: SchemeValue, marker?: EdMarker) {
    const b = models.backendNamed(backend, 'gptel'), request = fields(options), principal = threads.current;
    const messages = typeof request.prompt === 'string' ? [{ role: 'user', content: request.prompt, source: request.source }]
      : S.arr(request.messages ?? S.NIL).map((m: SchemeValue) => fields(m));
    if (request.system) messages.push({ role: 'system', content: request.system });
    const name = (value: SchemeValue) => value instanceof S.Sym ? value.name : value;
    const { model, tier } = models.resolve(b, name(request.tier), name(request.model));
    const caller = legacyModelCaller(S, request.caller, 'gptel');
    const target = marker?.buffer ?? Ed.E.current;
    const job = Ed.jobs.start({ name: `gptel ${b.name}`, kind: 'ai', owner: target }, async (ctx: EdJobContext) => {
      const thread = threads.spawn(function* () {
        const check = () => ctx.throwIfCancelled();
        try {
          const prepared = yield* boundary.prepareLegacy(principal, b, messages, {
            project: request.project, check, progress: message => ctx.progress({ message }),
          });
          const stream = models.singleRoundG(b, { model, tier, caller, tools: [], messages: prepared.messages,
            maxTokens: request['max-tokens'], temperature: request.temperature, effort: request.effort }, prepared.recheck,
            function* () { yield* boundary.finishLegacy(prepared, 'sent', check); });
          let text = '', result: RoundResult;
          try {
            let value: SchemeValue;
            for (;;) {
              const step = stream.next(value);
              if (step.done) { result = step.value; break; }
              try {
                if (step.value instanceof RoundDelta) {
                  text += step.value.text; ctx.write(step.value.text);
                  if (onText) yield* S.applyG(onText, [text]);
                  value = undefined;
                } else value = yield step.value;
              } catch (e) { stream.throw(e); throw e; }
            }
          } finally { stream.return(undefined!); }
          const usage = result.usage ?? { input: 0, output: 0 };
          const answer = jsonToScheme(S, { text, model, tier, truncated: result.reason === 'length', 'input-tokens': usage.input, 'output-tokens': usage.output, rounds: 1 });
          if (finish) yield* S.applyG(finish, [answer]);
          return answer;
        } catch (e) {
          if (fail && !(e instanceof Aborted || e instanceof S.Interrupt || e instanceof S.Unwind)) yield* S.applyG(fail, [e]);
          throw e;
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
}

Object.assign(globalThis, { EdNativeAi: { install, installImage: installStandaloneImage } });
