/// <reference path="../src/ai-backends.d.ts" />
// The model layer (spec §12, §14.3, R14.4–R14.7, R12.13–R12.14, R16.15, R16.19): edwind holds the provider
// keys and runs every model call, for `sample` (a completion streamed to a web client, §12.2) and for gptel
// in the server image (§12.3).
//
// This adapter imports edit.json `models` into the editor owner's shared backend registry (src/ai.ts).
// scm/models.scm and scm/gptel.scm keep the legacy request and command surfaces.
//
// The guarded runtime in ai-models.mts serves this image and the standalone editor. The daemon's
// legacy sample, gptel and pi-agent-core paths retain pi-ai. It never sees a key: it gets
// KEY_PLACEHOLDER and Edwin's own fetch (fetchFor), which sends only to the backend's origin,
// refuses credential-bearing model redirects and retries rate limits by R12.13.
//
// Credentials (R14.5–R14.7): `(credential NAME)` is an opaque handle for the file NAME in
// $CREDENTIALS_DIRECTORY (systemd LoadCredential), bound to the origin of the backend it is configured for.
// The handle holds the name and the origin only; the key is read from the file when a request needs it and
// goes nowhere but the one request header. Printing gives #<credential NAME>; nothing else can reach the
// key: not string-append, not equal?, not the image writer, not a log line, not a condition's irritants.
//
// Network (R14.4): one primitive, `http-request`, an HTTPS client (plain http only to loopback). A
// credential is attached only to a request on its own origin (else the condition `credential-origin`);
// redirects are followed only on the same origin while a credential is attached; a cross-origin redirect
// fails the request. Scheme code may call http-request on any URL without a credential.
//
// Threads: http-request and the model calls are generator primitives (yield S.Block while they wait), so
// the image keeps sequencing edits meanwhile; a gptel stream runs on a background thread attributed to
// {kind: "agent", agent: "gptel:<backend>"} (R12.9) and every chunk wait is a blocking point that lets its
// edits out to every frame (R4.41). A `sample` runs on a background thread too, with JS callbacks that send
// the stream to its web client.
//
// Limits and accounting (§12.4): at most MAX_CONCURRENT model requests run at once (the rest queue), each
// under a 10 min deadline, with the provider's rate-limit retry (3 attempts, exponential, retry-after
// honoured). Each request logs one line (backend, model, tier, tokens, latency, caller; never the prompt or
// the key) and appends the same to <stateDir>/usage.jsonl, which `model-usage` sums over the last 30 days.
import fs from 'node:fs';
import path from 'node:path';
import { lookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { fileURLToPath } from 'node:url';
import { TextDecoder } from 'node:util';
import { ProtoError } from './proto.mts';
import { Aborted, jsonToScheme } from './threads.mts';
import type { LookupFunction } from 'node:net';
import type { Server, Log, Lisp, SchemeValue, ModelsConfig } from './main.mts';
import type { Client } from './session.mts';
import type { WireMessage } from './proto.mts';
import type { SchemeGen, Thread } from './threads.mts';
import { installAi } from './ai-daemon.mts';
import { checkModelUrl, Credential, DEFAULT_BACKEND, DEFAULT_TIERS, Gate, INFILL_DEADLINE_MS, isChatBackend,
  isLoopbackHost, MAX_CONCURRENT, MAX_PROMPT_BYTES, MAX_TOOL_ROUNDS, modelHttpError, ProviderModels,
  readCredentialSecret, REQUEST_DEADLINE_MS, RETRY_ATTEMPTS, RETRY_STATUS, retryAfterMs } from './ai-models.mts';
import type { Backend, ChatBackend, ChatMessage, InfillBackend, InfillRequest, ModelHttpRequest, ModelHttpResponse,
  ModelRequest, ModelSignal, RoundResult, ToolCallRequest, Usage } from './ai-models.mts';
import { defineModelAccounting, driveModelRoundG, legacyModelCaller, ModelAccounting, modelErrorCode, USAGE_DAYS, validModelCaller } from './ai-model-accounting.mts';
import { BODY_HEADERS, installSchemeHttp, MAX_REDIRECTS, REDIRECT_STATUS } from './scheme-http.mts';
import type { SchemeHttpHop } from './scheme-http.mts';

export { CREDENTIAL_NAME, Credential, DEFAULT_BACKEND, DEFAULT_TIERS, Gate, MAX_CONCURRENT, MAX_PROMPT_BYTES,
  MAX_ROUND_CALLS, MAX_TOOL_ROUNDS, MAX_TOOL_VALUE_BYTES, REQUEST_DEADLINE_MS, RETRY_ATTEMPTS, RoundDelta,
  validToolIdentifier } from './ai-models.mts';
export type { Backend, ChatBackend, ChatMessage, ImageInput, InfillBackend, InfillRequest, ModelRequest,
  RoundResult, Tiers, ToolCallRequest, ToolHistory, ToolHistoryBlock, ToolSpec, Usage } from './ai-models.mts';

/* The evaluator S of src, outside this program's types like the rest of L. */
type Scheme = Lisp['S'];
/* A generator primitive's body: yields S.Block while it waits, returns R. */
type Gen<R> = Generator<SchemeValue, R, SchemeValue>;
type PrimFn = (args: SchemeValue[]) => SchemeValue;
type PrimGen = (args: SchemeValue[]) => SchemeGen;

type LegacyRequest = {
  request: ModelRequest;
  messages: { role: string; content: string; source?: SchemeValue }[];
  project?: SchemeValue;
};
/* The callbacks of completeG: onText(full) synchronous, onTextG(full) between chunks, toolG(call) the tool's result. */
export interface ModelHooks {
  checkSend?: () => void;
  onText?: (full: string) => void;
  onTextG?: ((full: string) => SchemeGen) | null;
  toolG?: (call: ToolCallRequest) => Gen<string>;
}
export interface ModelResult { text: string; truncated: boolean; model: string | null; tier: string; usage: Usage; rounds: number }
/* A sample being streamed to a web client (§12.2). */
export interface ToolAnswer { error?: string; result?: unknown }
export interface SampleStream {
  text: string;
  pending: Map<string, { resolve: (a: ToolAnswer) => void; reject: (e: unknown) => void }>;
  ended: boolean; job: EdJob<ModelResult> | null;
}
type SampleError = { t: 'sample.error'; sid: string; code: string; message: string; text?: string };

/* ---------- pi-ai's shapes (the parts this file builds and reads) ---------- */
type PiApi = 'anthropic-messages' | 'openai-completions';
type PiText = { type: 'text'; text: string };
type PiImage = { type: 'image'; data: string; mimeType: string };
type PiToolCall = { type: 'toolCall'; id: string; name: string; arguments: Record<string, unknown>; argumentsError?: unknown };
type PiUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } };
export interface PiAssistant {
  role: 'assistant'; content: (PiText | PiToolCall | { type: 'thinking' })[]; api: string; provider: string; model: string;
  usage: PiUsage; stopReason: 'stop' | 'length' | 'toolUse' | 'error' | 'aborted'; rawStopReason?: unknown; errorMessage?: string; timestamp: number;
}
type PiMessage =
  | { role: 'user'; content: string | (PiText | PiImage)[]; timestamp: number }
  | PiAssistant
  | { role: 'toolResult'; toolCallId: string; toolName: string; content: PiText[]; isError: boolean; timestamp: number };
interface PiContext { systemPrompt?: string; messages: PiMessage[]; tools?: { name: string; description: string; parameters: unknown }[] }
type PiEvent = { type: string; delta?: string; error?: PiAssistant; partial?: PiAssistant };
export interface PiStream extends AsyncIterable<PiEvent> { result(): Promise<PiAssistant> }
type PiStreamFn = (model: unknown, context: unknown, options: Record<string, unknown>) => PiStream;
/* What fetchFor saw of one call, so a failed round gives Edwin's condition, not pi-ai's text. */
interface CallState { failure: SchemeValue | null; status: number }
export const name = 'models';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCM_FILE = path.join(HERE, '..', 'scm', 'models.scm');
/* gptel's commands, which frames load as well (scm/gptel.scm). */
const COMMANDS_FILE = path.join(HERE, '..', 'scm', 'gptel.scm');
const PI_API: Record<EdAIHttpAdapter, PiApi> = { anthropic: 'anthropic-messages', 'openai-chat': 'openai-completions' };
/* The apiKey pi-ai is given; fetchFor puts the key in its place on the credential's origin, else drops the header. */
export const KEY_PLACEHOLDER = 'edwin-credential-placeholder';
interface PiApis { stream: Record<EdAIHttpAdapter, PiStreamFn>; normalize: (c: PiContext) => unknown }
let piApis: Promise<PiApis> | null = null;
/* pi-ai's two APIs and its context normalizer (system prompt and tools become the leading system message of
   the transcript), imported once: about 80 ms and 35 MiB, so not at startup. */
export const loadPi = () => (piApis ??= Promise.all([
  import('@earendil-works/pi-ai/api/anthropic-messages'), import('@earendil-works/pi-ai/api/openai-completions'),
  import('@earendil-works/pi-ai/utils/transcript'),
]).then(([a, o, t]) => ({ stream: { anthropic: a.stream as unknown as PiStreamFn, 'openai-chat': o.stream as unknown as PiStreamFn }, normalize: t.normalizeContext as unknown as (c: PiContext) => unknown })));

/* ---------- credentials (R14.5–R14.7) ---------- */
export const credentialsDirectory = (): string | null => process.env.CREDENTIALS_DIRECTORY || null;
/* The key of handle C, read from its file now, or null when the directory or the file is missing or empty. */
const readCredentialFile = (name: string): string | null => {
  const dir = credentialsDirectory();
  return dir ? fs.readFileSync(path.join(dir, name), 'utf8') : null;
};
export const readSecret = (c: Credential): string | null => readCredentialSecret(c.name, readCredentialFile);
export const originOf = (url: string): string | null => { try { return new URL(String(url)).origin; } catch (e) { return null; } };
export const isLoopback = (url: string): boolean => { try { return isLoopbackHost(new URL(String(url)).hostname); } catch { return false; } };
const loopbackLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (err, addresses) => {
    const local = addresses?.filter(({ address }) => isLoopbackHost(address));
    if (err || !local?.length) callback(err ?? new Error('localhost did not resolve to loopback'), '');
    else if (options.all) callback(null, local);
    else callback(null, local[0].address, local[0].family);
  });
};
/* ---------- the HTTP engine ---------- */
const sleep = (ms: number) => new Promise<void>(r => { const h = setTimeout(r, ms); h.unref(); });
const hostOf = (url: string) => { try { return new URL(url).host; } catch (e) { return '?'; } };
/* Raw bytes are decoded incrementally and only on demand, after the receive boundary. */
function modelResponse(r: { status: number; headers: Record<string, string | undefined> }, maxBytes: number,
    read: () => Promise<IteratorResult<Uint8Array>>, stop: () => void, decoder = new TextDecoder()): ModelHttpResponse {
  let used = 0, ended = false;
  return { ...r,
    async next() {
      while (!ended) {
        const { value, done } = await read();
        if (done) { ended = true; return decoder.decode() || null; }
        if ((used += value.byteLength) > maxBytes) throw new Error('AI model response exceeded its size limit');
        const text = decoder.decode(value, { stream: true });
        if (text) return text;
      }
      return null;
    },
    cancel() { ended = true; stop(); },
  };
}

function openNodeHttp(r: SchemeHttpHop, u: URL, decoder?: TextDecoder): Promise<ModelHttpResponse> {
  const mod = u.protocol === 'https:' ? https : http;
  // The DNS loopback alias may only connect to a loopback address.
  const lookup = r.fixedLoopback && u.hostname === 'localhost' ? loopbackLookup : undefined;
  return new Promise((resolve, reject) => {
    const req = mod.request(u, { method: r.method, headers: r.headers, signal: r.signal as AbortSignal, agent: false, lookup }, res => {
      const headers = Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v]));
      // An error before the consumer advances the iterator is still reported by the iterator.
      res.on('error', () => {});
      const body = res[Symbol.asyncIterator]();
      resolve(modelResponse({ status: res.statusCode!, headers }, r.maxBytes, () => body.next(), () => req.destroy(), decoder));
    });
    req.once('error', reject);
    req.end(r.body);
  });
}

async function openModelHttp(r: ModelHttpRequest): Promise<ModelHttpResponse> {
  const u = new URL(r.url), signal = r.signal as AbortSignal;
  if (r.fixedLoopback && u.hostname === 'localhost') return openNodeHttp(r, u);
  const res = await fetch(u, { method: r.method, headers: r.headers, body: r.body, signal, redirect: 'manual' });
  const reader = res.body?.getReader();
  return modelResponse({ status: res.status, headers: Object.fromEntries(res.headers) }, r.maxBytes,
    async () => {
      const read = await reader?.read();
      return read && !read.done ? { done: false, value: read.value } : { done: true, value: undefined };
    },
    () => { void reader?.cancel().catch(() => {}); });
}

function modelRetryWait(ms: number, signal: ModelSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      try { signal.throwIfAborted(); } catch (e) { reject(e); }
    };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms).unref();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

const ZERO_USAGE: PiUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/* ---------- the module ---------- */
export class Models {
  declare server: Server; declare log: Log; declare L: Lisp; declare S: Scheme;
  declare cfg: ModelsConfig;
  declare credentials: Map<string, string>;
  declare catalog: EdAIBackendRegistry;
  declare backends: ReadonlyMap<string, Backend>;
  declare headers: WeakMap<EdAIBackend, Record<string, string>>;
  declare gate: Gate; declare accounting: ModelAccounting;
  declare provider: ProviderModels;
  declare streams: Map<Client, Map<string, SampleStream>>;
  declare stopped: boolean;
  constructor(server: Server) {
    this.server = server; this.log = server.log; this.L = server.L; this.S = server.L.S;
    this.cfg = server.cfg.models && typeof server.cfg.models === 'object' ? server.cfg.models : {};
    this.catalog = globalThis.EdAIBackends;
    this.provider = new ProviderModels({
      parseUrl: s => new URL(s), byteLength: Buffer.byteLength, readCredential: readCredentialFile,
      open: openModelHttp, sleep: modelRetryWait,
      error: (kind, message, irritants = []) => new this.S.SchemeError(kind, message, irritants),
      warn: (backend, reason) => this.log.warn('models', { backend, event: 'ignored credential', reason }),
      retry: (backend, status, attempt, waitMs) => this.log.info('model', { backend, event: 'retry', status, attempt, waitMs }),
    }, this.catalog, this.S.NIL);
    this.credentials = this.provider.credentials;
    this.backends = this.provider.backends;
    this.headers = this.provider.headers;
    this.gate = new Gate(MAX_CONCURRENT);
    const usageFile = path.join(server.cfg.stateDir, 'usage.jsonl');
    this.accounting = new ModelAccounting(this.S, {
      read() {
        try { return fs.readFileSync(usageFile, 'utf8'); }
        catch (e) { if (e.code !== 'ENOENT') throw e; return null; }
      },
      append(line) { fs.appendFileSync(usageFile, line, { mode: 0o600 }); },
    }, this.log);
    this.streams = new Map();                           // connection -> sid -> sample stream
    this.stopped = false;
  }

  /* ---------- configuration (R12.3, §15.2) ---------- */
  /* R12.4: a backend is usable with a readable credential, or with none on a loopback origin (a local server). */
  usable(b: Backend | null | undefined): boolean { return this.provider.usable(b); }
  backendNamed(x: SchemeValue, who = 'gptel'): ChatBackend {
    return this.provider.backendNamed(x instanceof this.S.Sym ? x.name : x, who, v => this.S.write(v));
  }
  infillBackend(x: SchemeValue): InfillBackend { return this.provider.infillBackend(x instanceof this.S.Sym ? x.name : x); }
  chatBackends(): IterableIterator<ChatBackend> { return this.provider.chatBackends(); }
  currentBackend(): ChatBackend | null {
    let nm: string | null = null;
    try { const v = this.L.get('gptel-backend'); nm = v instanceof this.S.Sym ? v.name : typeof v === 'string' ? v : null; } catch (e) { /* unbound */ }
    const preferred = nm ? this.backends.get(nm) : undefined;
    if (preferred && isChatBackend(preferred)) return preferred;
    const fallback = this.backends.get(DEFAULT_BACKEND);
    return fallback && isChatBackend(fallback) ? fallback : this.chatBackends().next().value ?? null;
  }
  /* The backend a request may use now: the current one when usable, else a user-error naming what is missing (R12.4). */
  requireUsable<B extends Backend>(b: B, who: string): B { return this.provider.requireUsable(b, who, this.usable(b)); }
  backendInfo(b: Backend) { return this.provider.backendInfo(b, this.usable(b)); }
  resolve(b: Backend, requestedTier: unknown, model: unknown) { return this.provider.resolve(b, requestedTier, model); }
  status() {
    const b = this.currentBackend();
    const on = this.usable(b);
    return { sample: on, models: on ? { ...b!.tiers } : {}, modelRequests: this.accounting.running, modelQueued: this.gate.queued };
  }

  /* ---------- one model request (shared by sample and gptel) ---------- */
  /* REQ: {model, tier, system, messages: [{role, content, images?}], tools: [{name, description, inputSchema}],
     maxTokens, effort, temperature, caller}. HOOKS: onText(full) (synchronous), onTextG(full) (a generator run
     between chunks, for Scheme callbacks) and toolG({callId, name, input}) (a generator returning the result
     string). Returns {text, truncated, model, tier, usage: {input, output}, rounds}. */
  *completeG(b: ChatBackend, req: ModelRequest, hooks: ModelHooks): Gen<ModelResult> {
    const self = this, abort = new AbortController();
    return yield* this.accounting.trackG(this.gate, b, req, error => abort.abort(error), function* (deadline, usage) {
      const ctx = self.contextOf(b, req);
      let text = '', truncated = false, rounds = 0;
      for (rounds = 1; rounds <= MAX_TOOL_ROUNDS; rounds++) {
        const msg = yield* self.callG(b, req, ctx, abort, deadline, usage, hooks, s => joinRounds(text, s));
        text = joinRounds(text, roundText(msg));
        const calls = msg.content.filter((c): c is PiToolCall => c.type === 'toolCall');
        if (!calls.length) { truncated = msg.stopReason === 'length'; break; }
        if (!hooks.toolG || msg.stopReason !== 'toolUse') { truncated = true; break; }
        ctx.messages.push(msg);
        for (const c of calls) {
          const result = yield* hooks.toolG({ callId: c.id, name: c.name, input: c.arguments || {} });
          ctx.messages.push({ role: 'toolResult', toolCallId: c.id, toolName: c.name, content: [{ type: 'text', text: String(result) }], isError: false, timestamp: Date.now() });
        }
        if (rounds === MAX_TOOL_ROUNDS) truncated = true;
      }
      return { text, truncated, model: req.model, tier: req.tier, usage, rounds };
    });
  }

  *singleRoundG(b: ChatBackend, req: ModelRequest, checkSend: () => void, beginReceive: () => Gen<void>): Gen<RoundResult> {
    const abort = new AbortController();
    return yield* this.accounting.trackG(this.gate, b, req, error => abort.abort(error), (deadline, usage) =>
      driveModelRoundG(this.S, this.provider.singleRound(b, req, { checkSend, signal: abort.signal, deadline, usage }), abort.signal, beginReceive), true);
  }

  *infillG(b: InfillBackend, req: InfillRequest, checkSend: () => void, beginReceive: () => Gen<void>): Gen<RoundResult> {
    const abort = new AbortController();
    return yield* this.accounting.trackG(this.gate, b, req, error => abort.abort(error), deadline =>
      driveModelRoundG(this.S, this.provider.infill(b, req, { checkSend, signal: abort.signal, deadline }), abort.signal, beginReceive),
    true, INFILL_DEADLINE_MS);
  }
  /* One round through pi-ai. Streamed text reaches HOOKS.onText at once and HOOKS.onTextG after each delta (a
     blocking point of the thread); FULL maps a round's text to the whole. A failed round throws Edwin's
     condition: the one fetchFor raised, else a host-authored condition. */
  *callG(b: ChatBackend, req: ModelRequest, ctx: PiContext, abort: AbortController, deadline: number, usage: Usage,
      hooks: ModelHooks, full?: (round: string) => string): Gen<PiAssistant> {
    const S = this.S;
    const pi: PiApis = yield new S.Block(loadPi(), 'loading pi-ai');
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new S.SchemeError('timeout', `the model request to ${b.name} passed its ${REQUEST_DEADLINE_MS / 60000} min deadline`, []);
    const state: CallState = { failure: null, status: 0 };
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; abort.abort(); }, remaining).unref();
    try {
      const options: Record<string, unknown> = {
        apiKey: KEY_PLACEHOLDER, signal: abort.signal, fetch: this.fetchFor(b, state, deadline, hooks.checkSend), maxRetries: 0,
        maxTokens: req.maxTokens || 4096, headers: { ...this.headers.get(b) },
      };
      if (typeof req.temperature === 'number') options.temperature = req.temperature;
      if (req.effort) {
        if (b.adapter === 'anthropic') { options.thinkingEnabled = true; options.effort = req.effort; }
        else options.reasoningEffort = req.effort;
      }
      const es = pi.stream[b.adapter](this.modelOf(b, req), pi.normalize(ctx), options);
      const it = es[Symbol.asyncIterator]();
      let round = '';
      for (;;) {
        const r: IteratorResult<PiEvent> = yield new S.Block(it.next(), `gptel ${b.name} ${hostOf(b.endpoint)}`);
        if (r.done) break;
        if (r.value.type !== 'text_delta' || !r.value.delta) continue;
        if (full && (hooks.onText || hooks.onTextG)) {
          round += r.value.delta;
          const t = full(round);
          hooks.onText?.(t);
          if (hooks.onTextG) yield* hooks.onTextG(t);
        }
      }
      const msg: PiAssistant = yield new S.Block(es.result(), `gptel ${b.name} result`);
      usage.input += msg.usage.input || 0; usage.output += msg.usage.output || 0;
      if (msg.stopReason !== 'error' && msg.stopReason !== 'aborted') return msg;
      if (timedOut) throw new S.SchemeError('timeout', `the request to ${hostOf(b.endpoint)} passed its deadline`, []);
      if (state.failure) throw state.failure;
      if (state.status) throw new S.SchemeError('http-error', modelHttpError(state.status), [state.status]);
      if (msg.stopReason === 'aborted') throw new S.SchemeError('cancelled', 'the request was cancelled', []);
      throw new S.SchemeError('http-error', 'AI transport ended before a valid stop', []);
    } catch (e) {
      if (e instanceof S.SchemeError || e instanceof S.Unwind || e instanceof S.Interrupt || e instanceof Aborted) throw e;
      if (timedOut) throw new S.SchemeError('timeout', 'The model request passed its deadline', []);
      if (abort.signal.aborted) throw new S.SchemeError('cancelled', 'The request was cancelled', []);
      throw new S.SchemeError('http-error', 'AI model transport failed', []);
    } finally { clearTimeout(timer); }
  }
  /* pi-ai builds the body; Edwin owns the destination and checks again at each attempt. An HTTP failure
     only exposes its status. Neither a credentialed nor an approved request can redirect its payload. */
  fetchFor(b: Backend, state: CallState, deadline: number, checkSend?: () => void): typeof fetch {
    const S = this.S, who = `gptel ${b.name}`, cred = b.credential;
    const error = (kind: string, message: string, irritants: SchemeValue[] = []) => new S.SchemeError(kind, message, irritants);
    const checkUrl = (url: string) => checkModelUrl(url, who, s => new URL(s), error);
    const fail = (e: SchemeValue): never => { state.failure = e; throw e; };
    return async (_input, init = {}) => {
      let u = checkUrl(b.endpoint);
      if (cred && u.origin !== cred.origin) fail(error('credential-origin', `${who}: ${cred.__print()} is bound to ${cred.origin}, not ${u.origin}`, [cred]));
      const base = new Headers(init.headers);
      for (let attempt = 0; ; attempt++) {
        let method = (init.method || 'POST').toUpperCase(), body = init.body;
        for (let hop = 0; ; hop++) {
          try { checkSend?.(); } catch (e) { return fail(e); }
          const headers = new Headers(base);
          for (const [k, v] of [...headers]) {
            if (!v.includes(KEY_PLACEHOLDER)) continue;
            if (!cred) { headers.delete(k); continue; }
            const secret = readSecret(cred);
            if (secret === null) fail(new S.SchemeError('user-error', `${who}: ${cred.__print()} is not available: no readable file ${cred.name} in the credentials directory (LoadCredential)`, [cred]));
            try { headers.set(k, v.split(KEY_PLACEHOLDER).join(secret!)); }
            catch { return fail(error('http-error', 'Model credential cannot be used as a request header')); }
          }
          if (body === undefined || body === null) for (const k of BODY_HEADERS) headers.delete(k);
          let res: Response;
          try { res = await fetch(u, { method, headers, body, signal: init.signal, redirect: 'manual' }); }
          catch { return fail(error(init.signal?.aborted ? 'cancelled' : 'http-error', 'AI model transport failed')); }
          if (REDIRECT_STATUS.has(res.status) && res.headers.get('location')) {
            await res.body?.cancel();
            if (hop >= MAX_REDIRECTS) fail(error('http-error', `${who}: too many redirects from ${hostOf(b.endpoint)}`));
            let next: URL;
            try { next = new URL(res.headers.get('location')!, u); } catch (e) { return fail(error('http-error', `${who}: a redirect from ${u.host} named no valid location`)); }
            if (cred && next.origin !== u.origin) fail(error('credential-origin', 'Credential-bearing model request redirected to another origin and was not followed', [cred]));
            if (cred || checkSend) return fail(error('http-error', 'AI model request refused a redirect'));
            u = checkUrl(next.href);
            if ((res.status === 301 || res.status === 302 || res.status === 303) && method !== 'GET' && method !== 'HEAD') { method = 'GET'; body = undefined; }
            continue;
          }
          if (res.ok) return res;
          await res.body?.cancel();
          if (RETRY_STATUS.has(res.status) && attempt + 1 < RETRY_ATTEMPTS) {
            const wait = Math.min(retryAfterMs(res.headers.get('retry-after') ?? undefined) ?? 1000 * 2 ** attempt, Math.max(0, deadline - Date.now()));
            this.log.info('model', { backend: b.name, event: 'retry', status: res.status, attempt: attempt + 1, waitMs: wait });
            await sleep(wait);
            break;
          }
          state.status = res.status;
          return new Response(null, { status: res.status });
        }
        u = checkUrl(b.endpoint);
      }
    };
  }
  /* A pi-agent-core stream function for backend B (server/agent.mts): each model call of an agent takes a slot of
     the gate, runs through pi-ai with fetchFor under the 10 min deadline, and logs one usage line for CALLER.
     Do not pass SDK or provider error text to the agent. */
  agentStream(b: Backend, caller: string, checkSend?: () => void): (model: unknown, context: unknown, options?: Record<string, unknown>) => Promise<PiStream> {
    if (!isChatBackend(b)) throw new this.S.SchemeError('user-error', 'pi: expected a chat backend', []);
    return async (model, context, options = {}) => {
      const pi = await loadPi();
      const m = model as { id: string };
      const ticket = this.gate.acquire();
      await ticket.promise;
      const startedAt = Date.now(), deadline = startedAt + REQUEST_DEADLINE_MS;
      const end = this.accounting.start(b, { model: m.id, tier: null, caller }, startedAt);
      const state: CallState = { failure: null, status: 0 };
      const signals = [AbortSignal.timeout(REQUEST_DEADLINE_MS), ...(options.signal instanceof AbortSignal ? [options.signal] : [])];
      const transportError = () => new this.S.SchemeError('http-error', 'AI model transport failed', []);
      let es: PiStream;
      try {
        es = pi.stream[b.adapter](model, context, {
          ...options, apiKey: KEY_PLACEHOLDER, fetch: this.fetchFor(b, state, deadline, checkSend), maxRetries: 0,
          signal: AbortSignal.any(signals), headers: { ...this.headers.get(b) },
        });
      } catch {
        const error = transportError();
        ticket.cancel(); end({ input: 0, output: 0 }, error);
        throw error;
      }
      const sanitize = (msg: PiAssistant) => {
        if (msg.stopReason === 'error')
          msg.errorMessage = state.failure instanceof this.S.SchemeError ? this.messageOf(state.failure)
            : state.status ? modelHttpError(state.status) : 'AI model transport failed';
        else if (msg.stopReason === 'aborted') msg.errorMessage = 'The request was cancelled';
        return msg;
      };
      let finished: Promise<PiAssistant> | null = null;
      const finish = () => (finished ??= (async () => {
        try {
          const msg = sanitize(await es.result());
          const error = msg.stopReason === 'error' ? transportError()
            : msg.stopReason === 'aborted' ? new Aborted() : undefined;
          end({ input: msg.usage.input || 0, output: msg.usage.output || 0 }, error);
          return msg;
        } catch {
          const error = transportError();
          end({ input: 0, output: 0 }, error);
          throw error;
        } finally { ticket.cancel(); }
      })());
      return {
        async *[Symbol.asyncIterator]() {
          try {
            for await (const e of es) {
              if (e.error) sanitize(e.error);
              if (e.partial) sanitize(e.partial);
              yield e;
            }
          } catch { throw transportError(); }
          finally { await finish().catch(() => {}); }
        },
        result: finish,
      } as PiStream;
    };
  }
  /* pi-ai's model for REQ on B. Edwin's tiers name the model; pi-ai's base URL only steers its per-host
     compatibility choices (fetchFor posts to B.endpoint whatever the SDK builds). Effort asks for reasoning. */
  modelOf(b: Backend, req: ModelRequest): Record<string, unknown> {
    if (!isChatBackend(b)) throw new this.S.SchemeError('user-error', 'Expected a chat backend', []);
    const defaults = this.catalog.httpDefaults[b.adapter], endpoint = b.endpoint, origin = originOf(endpoint);
    const root = endpoint.endsWith(defaults.path) ? endpoint.slice(0, -defaults.path.length) : (origin || endpoint);
    return {
      id: req.model, name: req.model, api: PI_API[b.adapter], provider: b.adapter === 'anthropic' ? 'anthropic' : origin === defaults.base ? 'openai' : b.name,
      baseUrl: b.adapter === 'anthropic' ? root : root + '/v1', reasoning: !!req.effort, input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: req.maxTokens || 4096,
      ...(b.adapter === 'anthropic' && req.effort ? { compat: { forceAdaptiveThinking: true } } : {}),
    };
  }
  /* The conversation as pi-ai's context. REQ.messages are {role: user|assistant|system, content, images}: system
     messages join the system prompt; for the Messages API, turns of one role in a row join and the last turn is
     the user's. */
  contextOf(b: ChatBackend, req: ModelRequest): PiContext {
    const now = Date.now();
    const msgs: PiMessage[] = [];
    for (const m of req.messages) {
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      const text = typeof m.content === 'string' ? m.content : '';
      const last = msgs[msgs.length - 1];
      if (m.role === 'assistant') {
        if (b.adapter === 'anthropic' && last && last.role === 'assistant') { (last.content[0] as PiText).text += '\n\n' + text; continue; }
        msgs.push({ role: 'assistant', content: [{ type: 'text', text }], api: PI_API[b.adapter], provider: b.adapter === 'anthropic' ? 'anthropic' : 'openai', model: req.model || '', usage: ZERO_USAGE, stopReason: 'stop', timestamp: now });
        continue;
      }
      const images: PiImage[] = (m.images || []).filter(im => im && typeof im.data === 'string').map(im => ({ type: 'image', data: im.data, mimeType: typeof im.media_type === 'string' ? im.media_type : 'image/png' }));
      if (b.adapter === 'anthropic' && last && last.role === 'user' && typeof last.content === 'string' && !images.length) { last.content += '\n\n' + text; continue; }
      msgs.push({ role: 'user', content: images.length ? [...(text ? [{ type: 'text' as const, text }] : []), ...images] : text, timestamp: now });
    }
    const lastRole = msgs.at(-1)?.role;
    if (b.adapter === 'anthropic' && lastRole !== 'user')
      msgs.push({ role: 'user', content: 'Continue.', timestamp: now });
    const system = req.messages.filter(m => m.role === 'system').map(m => m.content).concat(req.system ? [req.system] : []).filter(Boolean).join('\n\n');
    const ctx: PiContext = { messages: msgs };
    if (system) ctx.systemPrompt = system;
    if (Array.isArray(req.tools) && req.tools.length) ctx.tools = req.tools.map(t => ({ name: t.name, description: t.description || '', parameters: t.inputSchema || { type: 'object', properties: {} } }));
    return ctx;
  }

  messageOf(e: any): string { // any: a condition of the evaluator, or whatever else was thrown
    const S = this.S;
    if (e instanceof S.Unwind) return 'cancelled';
    if (e instanceof S.SchemeError) return S.errorMessage(e);
    return e && e.message ? e.message : String(e);
  }

  /* ---------- sample: a completion streamed to a web client (§12.2) ---------- */
  /* The request of a sample: INPUT is a string or a list of {role, content}; IMAGES go on the last user
     message; CALLER labels it in the usage log (default `web`). */
  sampleRequest(b: Backend, msg: WireMessage): ModelRequest {
    const { input, images, tools, effort, caller } = msg;
    if (caller !== undefined && !validModelCaller(caller)) throw new ProtoError('bad_request', 'sample.caller is 1 to 32 of a-z, 0-9 and -');
    let messages: ChatMessage[];
    if (typeof input === 'string') messages = [{ role: 'user', content: input }];
    else if (Array.isArray(input)) messages = input.filter(m => m && typeof m === 'object' && typeof m.role === 'string').map(m => ({ role: m.role, content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '') }));
    else throw new ProtoError('bad_request', 'sample.input is a string or a list of messages');
    if (!messages.length) throw new ProtoError('bad_request', 'sample.input is empty');
    if (Array.isArray(images) && images.length) {
      let i = messages.length - 1; while (i >= 0 && messages[i].role !== 'user') i--;
      if (i < 0) { messages.push({ role: 'user', content: '' }); i = messages.length - 1; }
      messages[i] = { ...messages[i], images: images.filter(x => x && typeof x === 'object' && typeof x.data === 'string') };
    }
    const { model, tier } = this.resolve(b, msg.modelTier, msg.model);
    return { model, tier, messages, tools: Array.isArray(tools) ? tools.filter(t => t && typeof t.name === 'string') : [], effort: typeof effort === 'string' && effort ? effort : null, caller: caller || 'web' };
  }
  onSample(client: Client, msg: WireMessage) {
    const S = this.S;
    if (client.closed) return;
    const sid = msg.sid;
    if (typeof sid !== 'string' || !sid) throw new ProtoError('bad_request', 'sample needs a sid');
    const fail = (code: string, message: string, text?: string) => { const m: SampleError = { t: 'sample.error', sid, code, message }; if (text) m.text = text; client.send(m); };
    /* §7.9: streams are routed only for web clients, which deliver them to a page's tab. */
    if (client.kind !== 'web') { fail('bad_request', 'sample streams are routed for web clients only'); return; }
    const existing = this.streams.get(client);
    if (existing?.has(sid)) { fail('bad_request', `stream ${sid} is already running`); return; }
    const b = this.currentBackend();
    if (!this.usable(b)) { fail('sampling_disabled', b && b.credential ? `no language model: ${b.credential.__print()} is not loaded` : 'no language model is configured'); return; }
    if (Buffer.byteLength(JSON.stringify(msg.input ?? '')) + Buffer.byteLength(JSON.stringify(msg.images ?? [])) > MAX_PROMPT_BYTES) { fail('too_large', `the prompt is over ${MAX_PROMPT_BYTES >> 20} MiB`); return; }
    let req: ModelRequest;
    try { req = this.sampleRequest(b!, msg); } catch (e) { fail('bad_request', e.message); return; }
    const tab = typeof msg.tab === 'string' ? msg.tab : null;
    const stream: SampleStream = { text: '', pending: new Map(), ended: false, job: null };
    const streams = existing ?? new Map<string, SampleStream>();
    if (!existing) this.streams.set(client, streams);
    streams.set(sid, stream);
    const finish = () => {
      stream.ended = true;
      streams.delete(sid);
      if (!streams.size) this.streams.delete(client);
    };
    const self = this;
    const send = (m: WireMessage) => { if (!stream.ended && !client.closed) client.send(m); };
    const cancelled = () => new S.SchemeError('cancelled', 'the sample was cancelled', []);
    let context: EdJobContext | undefined, failure: { error: unknown } | null = null;
    const thread = this.server.threads.spawn(function* () {
      try {
        const r = yield* self.completeG(b!, req, {
          onText: full => {
            if (client.closed) { stream.job?.cancel(); throw cancelled(); }
            if (full !== stream.text) {
              context?.write(full.slice(stream.text.length));
              context?.progress({ message: 'Writing' });
              stream.text = full;
              send({ t: 'sample.text', sid, text: full });
            }
          },
          /* R12.5: the tool runs in the tab that asked; the thread waits for its tool_result or tool_error. */
          *toolG(call: ToolCallRequest) {
            if (client.closed) { stream.job?.cancel(); throw cancelled(); }
            const p = Promise.withResolvers<ToolAnswer>();
            stream.pending.set(call.callId, p);
            context?.progress({ message: `Waiting for ${call.name}` });
            try {
              send({ t: 'sample.tool', sid, callId: call.callId, name: call.name, input: call.input });
              const a: ToolAnswer = yield new S.Block(p.promise, `tool ${call.name} in the tab`);
              context?.progress({ message: 'Thinking' });
              return a.error !== undefined ? `Error: ${a.error}` : (typeof a.result === 'string' ? a.result : JSON.stringify(a.result ?? ''));
            } finally { stream.pending.delete(call.callId); }
          },
        });
        send({ t: 'sample.done', sid, text: r.text, truncated: r.truncated, modelTierApplied: r.tier, modelApplied: r.model });
        return r;
      } catch (e) {
        failure = { error: e };
        const m: SampleError = { t: 'sample.error', sid, code: modelErrorCode(self.S, e), message: self.messageOf(e) };
        if (stream.text) m.text = stream.text;
        send(m);
      } finally { finish(); }
    }, { kind: 'background', name: `sample ${sid}`, by: { kind: 'web', cid: client.cid, device: client.device, tab }, debugOnError: false });
    const stop = () => {
      const error = cancelled();
      for (const waiter of stream.pending.values()) waiter.reject(error);
      stream.pending.clear();
      thread.interrupt(error);
      return thread.done.then(() => {}, () => {
        // Interrupting a never-entered generator cannot run its catch/finally.
        if (!stream.ended) {
          send({ t: 'sample.error', sid, code: 'cancelled', message: 'the sample was cancelled' });
          finish();
        }
      });
    };
    const jobs: EdJobs = this.server.Ed.jobs;
    const job = stream.job = jobs.start<ModelResult>({ name: `Sample ${b!.name}`, kind: 'ai', quiet: true }, ctx => {
      context = ctx;
      ctx.progress({ message: 'Thinking' });
      ctx.onCancel(stop);
      return thread.done.then(value => {
        if (failure) throw failure.error;
        return value;
      });
    });
    void job.promise.catch(() => { if (job.state === 'cancelled' && !context) void stop(); });
  }
  onToolAnswer(client: Client, msg: WireMessage) {
    const s = this.streams.get(client)?.get(typeof msg.sid === 'string' ? msg.sid : '');
    if (!s || typeof msg.callId !== 'string') return;
    const p = s.pending.get(msg.callId); if (!p) return;
    s.pending.delete(msg.callId);
    if (msg.t === 'tool_error') p.resolve({ error: typeof msg.message === 'string' ? msg.message : 'tool error' });
    else p.resolve({ result: msg.result === undefined ? '' : msg.result });
  }
  /* R12.8: cancel aborts the HTTP request (the thread is interrupted at its wait and tears it down). */
  onCancel(client: Client, msg: WireMessage) {
    const s = this.streams.get(client)?.get(typeof msg.sid === 'string' ? msg.sid : '');
    s?.job?.cancel();
  }
  onDisconnect(client: Client) {
    const streams = this.streams.get(client);
    if (streams) for (const stream of streams.values()) stream.job?.cancel();
  }
  limits() { return { maxPromptBytes: MAX_PROMPT_BYTES, images: !!this.currentBackend(), tools: true }; }

  /* ---------- Scheme (models.scm builds on these) ---------- */
  /* Scheme may attach an ai-region snapshot to a prompt or individual message and name a project root. */
  requestOf(b: Backend, alist: SchemeValue, who: string): LegacyRequest {
    const S = this.S;
    const o: Record<string, SchemeValue> = Object.create(null);
    for (const p of S.arr(alist)) {
      if (!(p instanceof S.Pair) || !(p.car instanceof S.Sym))
        throw new S.SchemeError('wrong-type-argument', `${who}: a request is an alist with symbol keys`, []);
      o[p.car.name] = p.cdr;
    }
    const strOrNull = (v: SchemeValue): string | null => v === undefined || v === false ? null : v instanceof S.Sym ? v.name : typeof v === 'string' ? v : null;
    const messages: LegacyRequest['messages'] = [];
    if (typeof o.prompt === 'string') messages.push({ role: 'user', content: o.prompt, source: o.source });
    else if (o.source !== undefined && o.source !== false)
      throw new S.SchemeError('user-error', `${who}: put the source inside each structured message`, []);
    if (o.messages !== undefined && o.messages !== false) {
      for (const m of S.arr(o.messages)) {
        const mo: Record<string, SchemeValue> = Object.create(null);
        for (const p of S.arr(m)) if (p instanceof S.Pair && p.car instanceof S.Sym) mo[p.car.name] = p.cdr;
        const role = strOrNull(mo.role), content = typeof mo.content === 'string' ? mo.content : null;
        if ((role !== 'user' && role !== 'system' && role !== 'assistant') || content === null)
          throw new S.SchemeError('user-error', `${who}: each message needs a valid role and text content`, []);
        messages.push({ role, content, source: mo.source });
      }
    }
    if (!messages.length) throw new S.SchemeError('user-error', `${who}: nothing to send`, []);
    const { model, tier } = this.resolve(b, strOrNull(o.tier), strOrNull(o.model));
    if (typeof o.system === 'string' && o.system) messages.push({ role: 'system', content: o.system });
    const caller = legacyModelCaller(S, o.caller, who);
    const req: ModelRequest = { model, tier, messages: [], tools: [], caller };
    if (typeof o['max-tokens'] === 'number') req.maxTokens = o['max-tokens'];
    if (typeof o.temperature === 'number') req.temperature = o.temperature;
    const effort = strOrNull(o.effort); if (effort) req.effort = effort;
    return { request: req, messages, project: o.project };
  }
  resultAlist(r: ModelResult): SchemeValue {
    return jsonToScheme(this.S, { text: r.text, truncated: r.truncated, model: r.model, tier: r.tier, 'input-tokens': r.usage.input, 'output-tokens': r.usage.output, rounds: r.rounds });
  }

  /* ---------- install ---------- */
  install() {
    const { server, L, S } = this;
    this.catalog.useHost(this.provider.host);
    this.provider.configure(this.cfg);
    server.statusProviders.push(() => this.status());
    server.onMessage('sample', (client, msg) => this.onSample(client, msg));
    server.onMessage('tool_result', (client, msg) => this.onToolAnswer(client, msg));
    server.onMessage('tool_error', (client, msg) => this.onToolAnswer(client, msg));
    server.onMessage('cancel', (client, msg) => this.onCancel(client, msg));
    server.onDisconnect(client => this.onDisconnect(client));
    /* `call{cmd: "sample-limits"}` (§12.2): what a sample may carry. */
    server.defineCommand('sample-limits', () => ({ value: this.limits() }));
    server.defineCommand('model-usage', (_client, args) => { const d = Array.isArray(args) && Number.isInteger(args[0]) && (args[0] as number) > 0 ? args[0] as number : USAGE_DAYS; return { value: this.accounting.summary(d) }; });
    server.defineCommand('model-backends', () => ({ value: Array.from(this.chatBackends(), b => this.backendInfo(b)) }));
    this.definePrimitives();
    installAi(server, this);
    L.defvar('gptel-tiers', jsonToScheme(S, this.backends.get(DEFAULT_BACKEND)?.tiers || DEFAULT_TIERS), 'Alist of tier name to model for the default backend (R12.6).');
    L.defvar('gptel-backend', DEFAULT_BACKEND, 'Name of the backend gptel uses.');
    L.evalText(fs.readFileSync(SCM_FILE, 'utf8'));
    L.evalText(fs.readFileSync(COMMANDS_FILE, 'utf8'));
    L.evalText(fs.readFileSync(path.join(HERE, '..', 'scm', 'ai-agent.scm'), 'utf8'));
    /* The frame-side default names no server backend: point gptel at the configured one (R12.3). */
    const cur = L.get('gptel-backend');
    const selected = this.backends.get(cur instanceof S.Sym ? cur.name : String(cur));
    if (!selected || !isChatBackend(selected)) L.set('gptel-backend', DEFAULT_BACKEND);
    this.log.info('models', { backends: [...this.backends.keys()], credentials: [...this.credentials.keys()], sample: this.status().sample, credentialsDirectory: !!credentialsDirectory() });
  }
  definePrimitives() {
    const { server, L, S } = this, self = this;
    const D = (nm: string, args: string, doc: string, fn: PrimFn, gen?: PrimGen) => { const f = L.D(nm, args, doc, fn); f.where = 'server'; if (gen) f.gen = gen; return f; };
    const blocking = (nm: string, args: string, doc: string, gen: PrimGen) => D(nm, args, doc, () => { throw new S.SchemeError('cannot-block', `${nm}: cannot wait here`, []); }, gen);
    installSchemeHttp(L, this.provider, {
      parseUrl: s => new URL(s), byteLength: Buffer.byteLength, readCredential: readCredentialFile,
      cancellation: () => new AbortController(),
      open: async r => openNodeHttp(r, new URL(r.url), new TextDecoder('utf-8', { ignoreBOM: true })),
    }, 'server');

    /* Legacy daemon selection and status; constructor and registry are shared with the frame. */
    D('gptel-backends', '', 'Names of the defined chat backends.', () => S.listOf(Array.from(this.chatBackends(), b => b.name)));
    D('gptel-backend?', 'x', '#t if X is a chat backend.', ([x]) => this.catalog.is(x) && isChatBackend(x));
    D('%backend', 'name-or-backend', 'The backend named NAME, or a user-error.', ([x]) => this.backendNamed(x));
    D('%backend-info', 'name-or-backend', 'An alist describing the backend: name kind url origin credential (its name) models tiers usable.', ([x]) => jsonToScheme(S, this.backendInfo(this.backendNamed(x))));
    D('%backend-usable?', 'name-or-backend', '#t when the backend can be used now (R12.4).', ([x]) => this.usable(this.backendNamed(x)));
    D('%current-backend', '', 'The backend gptel-backend names, or the default.', () => this.currentBackend() || false);

    const jobs: EdJobs = server.Ed.jobs;
    const runningGptel = (owner: unknown) => jobs.list().find(j => j.kind === 'ai' && j.name.startsWith('gptel ') && j.state === 'running' && j.owner === owner);
    D('%gptel-running?', 'buffer', '#t while a gptel request is running in BUFFER.', ([b]) => !!runningGptel(b));
    D('%gptel-abort', 'buffer', 'Cancel the gptel request running in BUFFER, if any.', ([b]) => {
      const job = runningGptel(b);
      if (!job) return false;
      job.cancel(); return true;
    });

    function gptelThread(b: ChatBackend, pending: LegacyRequest, owner: EdJobOwner, marker: SchemeValue,
        cb: SchemeValue, done: SchemeValue, fail: SchemeValue, foreground = false) {
      const principal = server.threads.current, boundary = server.aiBoundary;
      const label = `gptel ${b.name}`;
      let context: EdJobContext, failure: { error: unknown } | null = null;
      const thread = server.threads.spawn(function* () {
        let size = 0;
        try {
          const check = () => {
            context.throwIfCancelled();
            if (self.backends.get(b.name) !== b) throw new S.SchemeError('user-error', 'AI backend changed before sending', []);
          };
          const prepared = yield* boundary.prepareLegacy(principal, b, pending.messages, {
            project: pending.project, check, progress: message => context.progress({ message }),
          });
          const req = pending.request;
          req.messages = prepared.messages;
          let r: ModelResult;
          try {
            r = yield* self.completeG(b, req, {
              checkSend() { check(); prepared.recheck(); },
              onText(full) { context.write(full.slice(size)); size = full.length; context.progress({ message: 'Writing' }); },
              onTextG: cb ? function* (text) { yield* S.applyG(cb, [text]); } : null,
            });
          } catch (e) {
            if (!(e instanceof S.Unwind || e instanceof S.Interrupt || e instanceof Aborted) && !context.cancelled)
              yield* boundary.finishLegacy(prepared, 'error', check);
            throw e;
          }
          yield* boundary.finishLegacy(prepared, r.truncated ? 'length' : 'done', check);
          const result = self.resultAlist(r);
          if (done) yield* tellG(server, principal, S.applyG(done, [result]));
          return foreground ? result : r.text;
        } catch (e) {
          if (e instanceof S.Unwind || e instanceof S.Interrupt || e instanceof Aborted) throw e;
          const error = e instanceof S.SchemeError ? e : new S.SchemeError('error', 'AI request failed', []);
          failure = { error };
          if (fail) yield* tellG(server, principal, S.applyG(fail, [error]));
          return false;
        }
      }, { kind: 'background', name: label, buffer: typeof owner === 'string' ? null : owner, by: { kind: 'agent', agent: `gptel:${b.name}` }, debugOnError: false });
      const job = jobs.start({
        name: label, owner, foreground, kind: 'ai', quiet: !foreground && !!fail,
        placeholder: marker ? { buffer: marker.buffer, position: () => marker.pos ?? 0 } : undefined,
      }, ctx => {
        context = ctx;
        ctx.progress({ message: 'Thinking' });
        ctx.onCancel(() => { thread.kill(); return thread.done.then(() => {}, () => {}); });
        return thread.done.then(value => {
          if (failure) throw failure.error;
          return value;
        }, e => {
          if (e instanceof Aborted) job.cancel();
          throw e;
        });
      });
      // The Scheme API still returns its thread. A job cancelled before launch must stop it too.
      void job.promise.catch(() => { if (job.state === 'cancelled') thread.kill(); });
      if (marker) void thread.done.then(() => marker.release(), () => marker.release());
      return { thread, job };
    }

    /* A synchronous Scheme caller waits on a tracked request; its own interruption leaves the request. */
    blocking('%model-request', 'backend request [on-text]', 'Run a guarded request; optional source and project tie edited text to an ai-region snapshot. Wait for the result alist.',
      function* ([bx, alist, onText]: SchemeValue[]) {
        const b = self.requireUsable(self.backendNamed(bx, 'gptel'), 'gptel');
        const req = self.requestOf(b, alist, 'gptel');
        const cb = onText === undefined || onText === false ? null : S.proc(onText, '%model-request');
        const { job } = gptelThread(b, req, server.Ed.E.current, null, cb, null, null, true);
        return yield new S.Block(job.promise, 'a model answer');
      });
    /* The same on a new background thread attributed to the agent gptel:<backend> (R12.9); returns the thread. */
    D('%model-stream', 'backend request on-text on-done on-error [marker]', 'Start a tracked REQUEST on a background thread attributed to "gptel:<backend>". Optional MARKER follows the insert point. Return the producer thread.', ([bx, alist, onText, onDone, onError, marker]: SchemeValue[]) => {
      const b = self.requireUsable(self.backendNamed(bx, 'gptel'), 'gptel');
      const req = self.requestOf(b, alist, 'gptel');
      const cb = onText === undefined || onText === false ? null : S.proc(onText, '%model-stream');
      const done = onDone === undefined || onDone === false ? null : S.proc(onDone, '%model-stream');
      const fail = onError === undefined || onError === false ? null : S.proc(onError, '%model-stream');
      if (marker && !(marker instanceof server.Ed.Marker)) throw S.typeErr('marker', marker, '%model-stream');
      return gptelThread(b, req, marker?.buffer || null, marker, cb, done, fail).thread;
    });
    defineModelAccounting(S, this.accounting, D);
  }
  shutdown() {
    this.stopped = true;
    for (const streams of this.streams.values()) for (const stream of streams.values()) {
      stream.ended = true;
      stream.job?.cancel();
    }
    this.streams.clear();
  }
}
/** Run BODY, a callback on a background thread, and show the message it leaves in the frame that ASKED. */
export function* tellG(server: Server, asked: Thread | null, body: SchemeGen): Gen<void> {
  const { E } = server.Ed;
  E.echo = '';
  yield* body;
  if (E.echo && asked?.client) asked.client.send({ t: 'msg', frame: asked.frame?.id, level: 'info', text: E.echo });
}
const joinRounds = (a: string, b: string) => (a && b ? a + '\n\n' + b : a || b || '');
const roundText = (m: PiAssistant) => m.content.map(c => (c.type === 'text' ? c.text : '')).join('');

export async function install(server: Server) {
  const m = new Models(server);
  server.models = m;
  m.install();
}
export async function shutdown(server: Server) { if (server.models) server.models.shutdown(); }
