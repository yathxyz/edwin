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
import { ProtoError } from './proto.mts';
import { Aborted, jsonToScheme } from './threads.mts';
import type { IncomingHttpHeaders } from 'node:http';
import type { LookupFunction } from 'node:net';
import type { Server, Log, Lisp, SchemeValue, ModelsConfig } from './main.mts';
import type { Client } from './session.mts';
import type { WireMessage } from './proto.mts';
import type { SchemeGen } from './threads.mts';
import { installAi } from './ai-daemon.mts';
import { checkModelUrl, Credential, DEFAULT_BACKEND, DEFAULT_TIERS, Gate, INFILL_DEADLINE_MS, isChatBackend,
  isLoopbackHost, MAX_CONCURRENT, MAX_PROMPT_BYTES, MAX_TOOL_ROUNDS, modelHttpError, parseJSON, ProviderModels,
  readCredentialSecret, REQUEST_DEADLINE_MS, RETRY_ATTEMPTS, RETRY_STATUS, retryAfterMs, ROUND_RECEIVE } from './ai-models.mts';
import type { Backend, ChatBackend, ChatMessage, InfillBackend, InfillRequest, ModelHttpRequest, ModelHttpResponse,
  ModelRequest, ModelSignal, RoundResult, RoundStream, ToolCallRequest, Usage } from './ai-models.mts';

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
/* A model request running now (model-requests). */
export interface RequestRecord { backend: string; model: string | null; tier: string | null; caller: string; startedAt: number }
/* One line of usage.jsonl (R12.14). */
export type UsageLine = { at: string; backend: string; model: string | null; tier: string | null; inputTokens: number; outputTokens: number; latencyMs: number; caller: string; error?: string };
export interface UsageRow { requests: number; inputTokens: number; outputTokens: number }
export interface UsageSummary {
  days: number; since: string; requests: number; errors: number; inputTokens: number; outputTokens: number; latencyMs: number;
  byModel: Record<string, UsageRow>; byCaller: Record<string, UsageRow>; byBackend: Record<string, UsageRow>;
}
/* A sample being streamed to a web client (§12.2). */
export interface ToolAnswer { error?: string; result?: unknown }
export interface SampleStream {
  text: string;
  pending: Map<string, { resolve: (a: ToolAnswer) => void; reject: (e: unknown) => void }>;
  ended: boolean; job: EdJob<ModelResult> | null;
}
type SampleError = { t: 'sample.error'; sid: string; code: string; message: string; text?: string };

/* ---------- the HTTP engine's shapes ---------- */
/* A body chunk handler: a plain function, or a generator function run between chunks. */
export type ChunkHandler = (chunk: string) => Gen<unknown> | void;
export interface HttpRequestOptions {
  url: string; method?: string; headers?: Record<string, unknown>; body?: string;
  credential?: Credential | null; credentialHeader?: string; credentialPrefix?: string;
  timeoutMs?: number; ctl: Ctl; who?: string;
}
interface StartOptions {
  method: string; headers: Record<string, string>; body: string | undefined; ctl: Ctl;
}
interface HttpStart { status: number; headers: IncomingHttpHeaders; queue: BodyQueue }
export interface HttpResult { status: number; headers: IncomingHttpHeaders; body: string; url: string }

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
export const USAGE_DAYS = 30;                        // R12.14
const CALLER_RE = /^[a-z0-9-]{1,32}$/;
export const MAX_REDIRECTS = 5;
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
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
/* The headers that describe a request body (the fetch standard's request-body-header names, with the framing
   ones): a redirect that drops the body drops them too, so the next hop never waits for a body that is not sent. */
const BODY_HEADERS = ['content-length', 'transfer-encoding', 'content-type', 'content-encoding', 'content-language', 'content-location'];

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
/* Body chunks of one response, consumed one promise at a time by the generator. */
class BodyQueue {
  declare items: string[]; declare waiter: (() => void) | null; declare ended: boolean; declare error: unknown;
  constructor() { this.items = []; this.waiter = null; this.ended = false; this.error = null; }
  push(x: string) { this.items.push(x); this.wake(); }
  end() { this.ended = true; this.wake(); }
  fail(e: unknown) { if (!this.error) this.error = e; this.ended = true; this.wake(); }
  wake() { const w = this.waiter; if (w) { this.waiter = null; w(); } }
  /* Resolves to a string chunk, or null at the end; rejects on a stream error. */
  next(): Promise<string | null> {
    if (this.items.length) return Promise.resolve(this.items.shift()!);
    if (this.ended) return this.error ? Promise.reject(this.error) : Promise.resolve(null);
    return new Promise<void>(r => { this.waiter = r; }).then(() => this.next());
  }
}
const sleep = (ms: number) => new Promise<void>(r => { const h = setTimeout(r, ms); h.unref(); });
const hostOf = (url: string) => { try { return new URL(url).host; } catch (e) { return '?'; } };
/* Raw bytes are decoded incrementally and only on demand, after the receive boundary. */
function modelResponse(r: { status: number; headers: Record<string, string | undefined> }, maxBytes: number,
    read: () => Promise<IteratorResult<Uint8Array>>, stop: () => void): ModelHttpResponse {
  const decoder = new TextDecoder();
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

async function openModelHttp(r: ModelHttpRequest): Promise<ModelHttpResponse> {
  const u = new URL(r.url), signal = r.signal as AbortSignal;
  if (r.fixedLoopback && u.hostname === 'localhost') {
    // DNS for the loopback alias must not send an approved local request off-machine.
    const mod = u.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = mod.request(u, { method: r.method, headers: r.headers, signal, agent: false, lookup: loopbackLookup }, res => {
        const headers = Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v]));
        const body = res[Symbol.asyncIterator]();
        resolve(modelResponse({ status: res.statusCode!, headers }, r.maxBytes, () => body.next(), () => req.destroy()));
      });
      req.once('error', reject);
      req.end(r.body);
    });
  }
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

/* The Scheme http-request primitive: never puts a header value in a condition. */
export class Http {
  declare S: Scheme; declare log: Log;
  constructor(S: Scheme, log: Log) { this.S = S; this.log = log; }
  err(kind: string, msg: string, irritants: SchemeValue[] = []): SchemeValue { return new this.S.SchemeError(kind, msg, irritants); }
  /* Refuse what R14.4 and R15.4 forbid. */
  checkUrl(url: string, who: string): URL {
    return checkModelUrl(url, who, s => new URL(s), (kind, msg) => this.err(kind, msg));
  }
  /* Start one request; resolves to {status, headers, queue} once the response headers arrive. CTL.req holds
     the live request so the caller can destroy it when its thread is interrupted. */
  start(u: URL, { method, headers, body, ctl }: StartOptions): Promise<HttpStart> {
    return new Promise((resolve, reject) => {
      if (ctl.timedOut) { reject(this.err('timeout', `the request to ${u.host} passed its deadline`)); return; }
      const mod = u.protocol === 'https:' ? https : http;
      let settled = false;
      const fail = (e: unknown) => { if (settled) return; settled = true; reject(e); };
      /* The condition for a connection that ends early: the thread's own cancel or deadline, else an HTTP error. */
      const reason = (what: string) => (ctl.timedOut ? this.err('timeout', `the request to ${u.host} passed its deadline`) : ctl.aborted ? this.err('cancelled', 'the request was cancelled') : this.err('http-error', what));
      const req = mod.request(u, { method, headers }, res => {
        settled = true;
        const q = new BodyQueue();
        res.setEncoding('utf8');
        res.on('data', (d: string) => q.push(d));
        res.on('end', () => q.end());
        res.on('close', () => { if (!res.complete) q.fail(reason(`the connection to ${u.host} closed before the response ended`)); });
        res.on('error', (e: NodeJS.ErrnoException) => q.fail(reason(`reading from ${u.host} failed: ${e.code || e.message}`)));
        ctl.res = res;
        resolve({ status: res.statusCode!, headers: res.headers, queue: q });
      });
      ctl.req = req;
      req.on('error', (e: NodeJS.ErrnoException) => fail(reason(`cannot reach ${u.host}: ${e.code || e.message}`)));
      if (body !== undefined && body !== null) req.write(body);
      req.end();
    });
  }
  /* The request as a whole: redirects, the credential rule, the body read in chunks.
     OPTS: url, method, headers (object), body (string), credential (Credential|null), credentialHeader,
     credentialPrefix, timeoutMs, ctl (a Ctl), who. ONCHUNK, if given, is called with each body
     chunk as it arrives (then the returned body is ''). */
  *requestG(opts: HttpRequestOptions, onChunk?: ChunkHandler | null): Gen<HttpResult> {
    const S = this.S, who = opts.who || 'http-request';
    const ctl = opts.ctl;
    let url = String(opts.url), method = (opts.method || 'GET').toUpperCase(), body = opts.body;
    const cred = opts.credential ?? null;
    let u = this.checkUrl(url, who);
    if (cred !== null) {
      if (!(cred instanceof Credential)) throw this.err('wrong-type-argument', `${who}: expected a (credential NAME) handle`);
      if (u.origin !== cred.origin) throw this.err('credential-origin', `${who}: ${cred.__print()} is bound to ${cred.origin}, not ${u.origin}`, [cred]);
    }
    if (opts.timeoutMs) ctl.arm(opts.timeoutMs);
    try { return yield* this.hopsG(u, method, body, cred, opts, onChunk); }
    finally { ctl.disarm(); }
  }
  *hopsG(u: URL, method: string, body: string | undefined, cred: Credential | null, opts: HttpRequestOptions, onChunk: ChunkHandler | null | undefined): Gen<HttpResult> {
    const S = this.S, who = opts.who || 'http-request', ctl = opts.ctl;
    let bodyDropped = false;
    for (let hop = 0; ; hop++) {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(opts.headers || {})) headers[String(k).toLowerCase()] = String(v);
      if (bodyDropped) for (const k of BODY_HEADERS) delete headers[k];
      if (cred) {
        const secret = readSecret(cred);
        if (secret === null) throw this.err('user-error', `${who}: ${cred.__print()} is not available: no readable file ${cred.name} in the credentials directory (LoadCredential)`, [cred]);
        headers[String(opts.credentialHeader || 'authorization').toLowerCase()] = (opts.credentialPrefix === undefined ? (String(opts.credentialHeader || 'authorization').toLowerCase() === 'authorization' ? 'Bearer ' : '') : opts.credentialPrefix) + secret;
      }
      if (body !== undefined && body !== null && headers['content-length'] === undefined) headers['content-length'] = String(Buffer.byteLength(body));
      const r: HttpStart = yield new S.Block(this.start(u, { method, headers, body, ctl }), `${who} ${u.host}`);
      if (REDIRECT_STATUS.has(r.status) && r.headers.location) {
        ctl.res!.resume();
        if (hop >= MAX_REDIRECTS) throw this.err('http-error', `${who}: too many redirects from ${hostOf(opts.url)}`);
        let next: URL;
        try { next = new URL(r.headers.location, u); } catch (e) { throw this.err('http-error', `${who}: a redirect from ${u.host} named no valid location`); }
        /* R14.4: with a credential attached a redirect may stay on the origin only. */
        if (cred && next.origin !== u.origin) throw this.err('credential-origin', `${who}: ${u.host} redirected to another origin (${next.host}) while ${cred.__print()} was attached; the request was not followed`, [cred]);
        u = this.checkUrl(next.href, who);
        if (r.status === 301 || r.status === 302 || r.status === 303) { if (method !== 'GET' && method !== 'HEAD') method = 'GET'; if (body !== undefined && body !== null) bodyDropped = true; body = undefined; }
        continue;
      }
      let text = '';
      for (;;) {
        const chunk: string | null = yield new S.Block(r.queue.next(), `${who} body from ${u.host}`);
        if (chunk === null) break;
        if (onChunk) { const v = onChunk(chunk); if (v && typeof v.next === 'function') yield* v; } else text += chunk;
      }
      ctl.req = null; ctl.res = null;
      return { status: r.status, headers: r.headers, body: text, url: u.href };
    }
  }
}
/* The live request of one requestG, so an interrupted thread can tear it down. */
export class Ctl {
  declare req: http.ClientRequest | null; declare res: http.IncomingMessage | null; declare timer: NodeJS.Timeout | null;
  declare aborted: boolean; declare timedOut: boolean;
  constructor() { this.req = null; this.res = null; this.timer = null; this.aborted = false; this.timedOut = false; }
  arm(ms: number) { this.disarm(); this.timer = setTimeout(() => { this.timedOut = true; if (this.req) { try { this.req.destroy(new Error('timeout')); } catch (e) { /* gone */ } } }, ms); this.timer.unref(); }
  disarm() { if (this.timer) { clearTimeout(this.timer); this.timer = null; } }
  destroy() { this.aborted = true; if (this.timer) { clearTimeout(this.timer); this.timer = null; } if (this.req) { try { this.req.destroy(); } catch (e) { /* gone */ } } this.req = null; this.res = null; }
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
  declare gate: Gate; declare http: Http; declare usageFile: string;
  declare provider: ProviderModels;
  declare streams: Map<Client, Map<string, SampleStream>>;
  declare requests: Map<number, RequestRecord>;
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
    this.http = new Http(this.S, this.log);
    this.usageFile = path.join(server.cfg.stateDir, 'usage.jsonl');
    this.streams = new Map();                           // connection -> sid -> sample stream
    this.requests = new Map();                          // thread id -> {backend, model, tier, caller, startedAt}
    this.stopped = false;
  }

  /* ---------- configuration (R12.3, §15.2) ---------- */
  /* (credential NAME): the handle, or a condition. */
  credential(nm: SchemeValue): Credential {
    const S = this.S;
    if (typeof nm !== 'string') throw S.typeErr('string', nm, 'credential');
    return this.provider.credential(nm);
  }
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
    return { sample: on, models: on ? { ...b!.tiers } : {}, modelRequests: this.requests.size, modelQueued: this.gate.queued };
  }

  /* ---------- one model request (shared by sample and gptel) ---------- */
  /* REQ: {model, tier, system, messages: [{role, content, images?}], tools: [{name, description, inputSchema}],
     maxTokens, effort, temperature, caller}. HOOKS: onText(full) (synchronous), onTextG(full) (a generator run
     between chunks, for Scheme callbacks) and toolG({callId, name, input}) (a generator returning the result
     string). Returns {text, truncated, model, tier, usage: {input, output}, rounds}. */
  *completeG(b: ChatBackend, req: ModelRequest, hooks: ModelHooks): Gen<ModelResult> {
    return yield* this.trackG(b, req, function* (self, abort, deadline, usage) {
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
    return yield* this.trackG(b, req, function* (self, abort, deadline, usage) {
      return yield* self.driveRoundG(self.provider.singleRound(b, req, { checkSend, signal: abort.signal, deadline, usage }), beginReceive);
    }, true);
  }

  *infillG(b: InfillBackend, req: InfillRequest, checkSend: () => void, beginReceive: () => Gen<void>): Gen<RoundResult> {
    return yield* this.trackG(b, req, function* (self, abort, deadline) {
      return yield* self.driveRoundG(self.provider.infill(b, req, { checkSend, signal: abort.signal, deadline }), beginReceive);
    }, true, INFILL_DEADLINE_MS);
  }

  private *driveRoundG(round: RoundStream, beginReceive: () => Gen<void>): Gen<RoundResult> {
    try {
      for (;;) {
        const event: Awaited<ReturnType<RoundStream['next']>> =
          yield new this.S.Block(round.next(), 'an AI provider response');
        if (event.done) return event.value;
        if (event.value === ROUND_RECEIVE) yield* beginReceive();
        else yield event.value;
      }
    } finally { void round.return(undefined!).catch(() => {}); }
  }

  private *trackG<T>(b: Backend, req: Pick<ModelRequest, 'model' | 'tier' | 'caller'>,
    run: (self: Models, abort: AbortController, deadline: number, usage: Usage) => Gen<T>, pull = false,
    deadlineMs = REQUEST_DEADLINE_MS): Gen<T> {
    const S = this.S, abort = new AbortController(), usage = { input: 0, output: 0 }, startedAt = Date.now();
    const t = this.server.threads.current;
    const rec: RequestRecord = { backend: b.name, model: req.model, tier: req.tier || null, caller: req.caller, startedAt };
    const ticket = this.gate.acquire();
    let acquired = false;
    try { yield new S.Block(ticket.promise, 'a model slot'); acquired = true; }
    finally { if (!acquired) ticket.cancel(); }
    if (t) this.requests.set(t.id, rec);
    let finished = false;
    const finish = (e?: unknown) => {
      if (finished) return;
      finished = true;
      abort.abort(e);
      this.gate.release();
      if (t) this.requests.delete(t.id);
      this.account(rec, usage, Date.now() - startedAt, e);
    };
    const deadline = startedAt + deadlineMs;
    // A consumer may park between ai-next calls; the slot must expire even then.
    const timer = pull ? setTimeout(() => finish(new S.SchemeError('timeout', 'AI request passed its deadline', [])),
      Math.max(0, deadline - Date.now())).unref() : undefined;
    try { return yield* run(this, abort, deadline, usage); }
    catch (e) { finish(e); throw e; }
    finally { clearTimeout(timer); finish(); }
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
    const fail = (e: SchemeValue): never => { state.failure = e; throw e; };
    return async (_input, init = {}) => {
      let u = this.http.checkUrl(b.endpoint, who);
      if (cred && u.origin !== cred.origin) fail(this.http.err('credential-origin', `${who}: ${cred.__print()} is bound to ${cred.origin}, not ${u.origin}`, [cred]));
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
            catch { return fail(this.http.err('http-error', 'Model credential cannot be used as a request header')); }
          }
          if (body === undefined || body === null) for (const k of BODY_HEADERS) headers.delete(k);
          let res: Response;
          try { res = await fetch(u, { method, headers, body, signal: init.signal, redirect: 'manual' }); }
          catch { return fail(this.http.err(init.signal?.aborted ? 'cancelled' : 'http-error', 'AI model transport failed')); }
          if (REDIRECT_STATUS.has(res.status) && res.headers.get('location')) {
            await res.body?.cancel();
            if (hop >= MAX_REDIRECTS) fail(this.http.err('http-error', `${who}: too many redirects from ${hostOf(b.endpoint)}`));
            let next: URL;
            try { next = new URL(res.headers.get('location')!, u); } catch (e) { return fail(this.http.err('http-error', `${who}: a redirect from ${u.host} named no valid location`)); }
            if (cred && next.origin !== u.origin) fail(this.http.err('credential-origin', 'Credential-bearing model request redirected to another origin and was not followed', [cred]));
            if (cred || checkSend) return fail(this.http.err('http-error', 'AI model request refused a redirect'));
            u = this.http.checkUrl(next.href, who);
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
        u = this.http.checkUrl(b.endpoint, who);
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
      const rec: RequestRecord = { backend: b.name, model: m.id, tier: null, caller, startedAt };
      const key = -startedAt - Math.random();               // not a thread id: agents run outside the threads
      this.requests.set(key, rec);
      const state: CallState = { failure: null, status: 0 };
      const signals = [AbortSignal.timeout(REQUEST_DEADLINE_MS), ...(options.signal instanceof AbortSignal ? [options.signal] : [])];
      const release = () => { ticket.cancel(); this.requests.delete(key); };
      const transportError = () => new this.S.SchemeError('http-error', 'AI model transport failed', []);
      let es: PiStream;
      try {
        es = pi.stream[b.adapter](model, context, {
          ...options, apiKey: KEY_PLACEHOLDER, fetch: this.fetchFor(b, state, deadline, checkSend), maxRetries: 0,
          signal: AbortSignal.any(signals), headers: { ...this.headers.get(b) },
        });
      } catch { release(); throw transportError(); }
      const sanitize = (msg: PiAssistant) => {
        if (msg.stopReason === 'error')
          msg.errorMessage = state.failure instanceof this.S.SchemeError ? this.messageOf(state.failure)
            : state.status ? modelHttpError(state.status) : 'AI model transport failed';
        else if (msg.stopReason === 'aborted') msg.errorMessage = 'The request was cancelled';
        return msg;
      };
      let finished: Promise<PiAssistant> | null = null;
      const finish = () => (finished ??= es.result().then(sanitize, () => { throw transportError(); }).finally(release).then(msg => {
        this.account(rec, { input: msg.usage.input || 0, output: msg.usage.output || 0 }, Date.now() - startedAt, msg.stopReason === 'error' ? new this.S.SchemeError('http-error', msg.errorMessage || 'error', []) : msg.stopReason === 'aborted' ? new this.S.SchemeError('cancelled', 'cancelled', []) : null);
        return msg;
      }));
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

  /* ---------- accounting (R12.14, R15.10) ---------- */
  account(rec: RequestRecord, usage: Usage, latencyMs: number, error: unknown) {
    const line: UsageLine = { at: new Date().toISOString(), backend: rec.backend, model: rec.model, tier: rec.tier, inputTokens: usage.input, outputTokens: usage.output, latencyMs, caller: rec.caller };
    if (error) line.error = this.codeOf(error);
    this.log.info('model', line);
    try { fs.appendFileSync(this.usageFile, JSON.stringify(line) + '\n', { mode: 0o600 }); } catch (e) { this.log.warn('models', { usage: 'append failed', error: e.message }); }
  }
  /* The last DAYS days of usage.jsonl, summed. */
  usage(days = USAGE_DAYS): UsageSummary {
    const since = Date.now() - days * 86400000;
    const out: UsageSummary = { days, since: new Date(since).toISOString(), requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, latencyMs: 0, byModel: {}, byCaller: {}, byBackend: {} };
    let text = '';
    try { text = fs.readFileSync(this.usageFile, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; return out; }
    for (const l of text.split('\n')) {
      if (!l) continue;
      const j = parseJSON<UsageLine>(l); if (!j || !j.at || Date.parse(j.at) < since) continue;
      out.requests++; if (j.error) out.errors++;
      out.inputTokens += j.inputTokens || 0; out.outputTokens += j.outputTokens || 0; out.latencyMs += j.latencyMs || 0;
      for (const [k, key] of [['byModel', j.model], ['byCaller', j.caller], ['byBackend', j.backend]] as const) {
        const m = out[k][key || '?'] || (out[k][key || '?'] = { requests: 0, inputTokens: 0, outputTokens: 0 });
        m.requests++; m.inputTokens += j.inputTokens || 0; m.outputTokens += j.outputTokens || 0;
      }
    }
    return out;
  }
  /* A condition's code for the wire and the usage log; never its irritants. */
  codeOf(e: any): string { // any: a condition of the evaluator, or whatever else was thrown
    const S = this.S;
    if (e instanceof S.Unwind) return 'cancelled';
    if (e instanceof S.SchemeError) {
      if (e.kind === 'cancelled' || e.kind === 'quit') return 'cancelled';
      if (e.kind === 'timeout') return 'timeout';
      if (e.kind === 'user-error') return 'sampling_disabled';
      if (e.kind === 'credential-origin') return 'credential_origin';
      if (e.kind === 'http-error') return 'upstream_error';
      return 'error';
    }
    return 'error';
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
    if (caller !== undefined && (typeof caller !== 'string' || !CALLER_RE.test(caller))) throw new ProtoError('bad_request', 'sample.caller is 1 to 32 of a-z, 0-9 and -');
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
        const m: SampleError = { t: 'sample.error', sid, code: self.codeOf(e), message: self.messageOf(e) };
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
    const caller = strOrNull(o.caller) || 'gptel';
    if (!CALLER_RE.test(caller)) throw new S.SchemeError('user-error', `${who}: invalid usage caller`, []);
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
    server.defineCommand('model-usage', (client, args) => { const d = Array.isArray(args) && Number.isInteger(args[0]) && (args[0] as number) > 0 ? args[0] as number : USAGE_DAYS; return { value: this.usage(d) }; });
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
    /* Keyword arguments as an object; symbol values become strings, lists arrays. */
    const keys = (args: SchemeValue[], who: string): Record<string, SchemeValue> => {
      const o: Record<string, SchemeValue> = {};
      for (let i = 0; i < args.length; i += 2) {
        const k = args[i];
        if (!(k instanceof S.Sym) || k.name[0] !== ':') throw new S.SchemeError('wrong-type-argument', `${who}: expected a keyword, got ${S.write(k)}`, [k]);
        if (i + 1 >= args.length) throw new S.SchemeError('wrong-number-of-arguments', `${who}: ${k.name} needs a value`, []);
        o[k.name.slice(1)] = args[i + 1];
      }
      return o;
    };
    const alistToObj = (v: SchemeValue, who: string): Record<string, string> => { const o: Record<string, string> = {}; if (v === undefined || v === false) return o; for (const p of S.arr(v)) { if (!(p instanceof S.Pair)) throw new S.SchemeError('wrong-type-argument', `${who}: expected an alist`, [v]); o[p.car instanceof S.Sym ? p.car.name : S.str(p.car, who)] = p.cdr instanceof S.Sym ? p.cdr.name : typeof p.cdr === 'string' ? p.cdr : S.write(p.cdr); } return o; };

    /* Credentials (R14.7, R16.15). */
    D('credential', 'name', 'The opaque handle for the credential file NAME in $CREDENTIALS_DIRECTORY, bound to its backend\'s origin (R14.7). Prints as #<credential NAME>; only http-request can use it, as a request header.', ([nm]) => this.credential(nm));
    D('credential?', 'x', '#t if X is a credential handle.', ([x]) => x instanceof Credential);
    D('credential-name', 'credential', 'The name of CREDENTIAL (never its contents).', ([c]) => { if (!(c instanceof Credential)) throw S.typeErr('credential', c, 'credential-name'); return c.name; });
    D('credential-origin', 'credential', 'The origin CREDENTIAL is bound to.', ([c]) => { if (!(c instanceof Credential)) throw S.typeErr('credential', c, 'credential-origin'); return c.origin; });
    D('credential-available?', 'credential', '#t if the file behind CREDENTIAL is loaded and readable.', ([c]) => { if (!(c instanceof Credential)) throw S.typeErr('credential', c, 'credential-available?'); return readSecret(c) !== null; });
    D('credential-names', '', 'The configured credential names.', () => S.listOf([...this.credentials.keys()]));

    /* http-request (R14.4). */
    blocking('http-request', 'url [:method m] [:headers alist] [:body string] [:credential c] [:credential-header name] [:timeout secs] [:on-chunk proc]',
      'An HTTPS request (plain http to loopback only); an alist ((status . n) (headers . alist) (body . string) (url . final-url)). A credential is sent only to its own origin, as the header :credential-header (default authorization, with Bearer); a cross-origin redirect fails the request while a credential is attached. With :on-chunk, PROC gets each body chunk as it arrives and body is "".',
      function* ([url, ...rest]: SchemeValue[]) {
        const o = keys(rest, 'http-request');
        const ctl = new Ctl();
        const onChunk = o['on-chunk'] !== undefined && o['on-chunk'] !== false ? S.proc(o['on-chunk'], 'http-request') : null;
        const timeout = o.timeout === undefined || o.timeout === false ? REQUEST_DEADLINE_MS : S.num(o.timeout, 'http-request') * 1000;
        try {
          const r = yield* self.http.requestG({
            url: S.str(url, 'http-request'), method: o.method === undefined ? 'GET' : (o.method instanceof S.Sym ? o.method.name : S.str(o.method, 'http-request')),
            headers: alistToObj(o.headers, 'http-request'), body: o.body === undefined || o.body === false ? undefined : S.str(o.body, 'http-request'),
            credential: o.credential === undefined || o.credential === false ? null : o.credential,
            credentialHeader: o['credential-header'] === undefined ? undefined : S.str(o['credential-header'], 'http-request'),
            timeoutMs: timeout, ctl, who: 'http-request',
          }, onChunk ? function* (chunk: string) { yield* S.applyG(onChunk, [chunk]); } : null);
          return S.listOf([S.cons(S.intern('status'), r.status), S.cons(S.intern('headers'), S.listOf(Object.entries(r.headers).map(([k, v]) => S.cons(k, Array.isArray(v) ? v.join(', ') : String(v))))), S.cons(S.intern('body'), r.body), S.cons(S.intern('url'), r.url)]);
        } finally { ctl.destroy(); }
      });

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
          if (done) yield* S.applyG(done, [result]);
          return foreground ? result : r.text;
        } catch (e) {
          if (e instanceof S.Unwind || e instanceof S.Interrupt || e instanceof Aborted) throw e;
          const error = e instanceof S.SchemeError ? e : new S.SchemeError('error', 'AI request failed', []);
          failure = { error };
          if (fail) yield* S.applyG(fail, [error]);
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
    /* The usage summary with Scheme-style keys: ((days . 30) (requests . n) (input-tokens . n) (by-model . ((name . ((requests . n) ...)))) ...). */
    const kebab = (k: string) => k.replace(/[A-Z]/g, c => '-' + c.toLowerCase());
    const usageAlist = (u: UsageSummary) => { const o: Record<string, unknown> = {}; for (const [k, v] of Object.entries(u)) { if (k.startsWith('by')) { const g: Record<string, Record<string, unknown>> = {}; for (const [nm, row] of Object.entries(v as Record<string, UsageRow>)) { const r: Record<string, unknown> = {}; for (const [rk, rv] of Object.entries(row)) r[kebab(rk)] = rv; g[nm] = r; } o[kebab(k)] = g; } else o[kebab(k)] = v; } return jsonToScheme(S, o); };
    D('%model-usage', '[days]', 'The usage of the last DAYS days (default 30) as an alist (R12.14): days since requests errors input-tokens output-tokens latency-ms by-model by-caller by-backend.', ([d]: SchemeValue[]) => usageAlist(this.usage(d === undefined || d === false ? USAGE_DAYS : S.num(d, 'model-usage'))));
    D('%model-requests', '', 'The model requests running now, as alists.', () => S.listOf([...this.requests.values()].map(r => jsonToScheme(S, { ...r, runningMs: Date.now() - r.startedAt }))));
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
const joinRounds = (a: string, b: string) => (a && b ? a + '\n\n' + b : a || b || '');
const roundText = (m: PiAssistant) => m.content.map(c => (c.type === 'text' ? c.text : '')).join('');

export async function install(server: Server) {
  const m = new Models(server);
  server.models = m;
  m.install();
}
export async function shutdown(server: Server) { if (server.models) server.models.shutdown(); }
