/// <reference path="../src/ai-backends.d.ts" />
// The model layer (spec §12, §14.3, R14.4–R14.7, R12.13–R12.14, R16.15, R16.19): edwind holds the provider
// keys and runs every model call, for `sample` (a completion streamed to a web client, §12.2) and for gptel
// in the server image (§12.3).
//
// This adapter imports edit.json `models` into the editor owner's shared backend registry (src/ai.ts).
// scm/models.scm and scm/gptel.scm keep the legacy request and command surfaces.
//
// The wire formats are pi-ai's (@earendil-works/pi-ai, server/package.json): each kind maps to one of its
// APIs (PI_API), loaded on the first request. Edwin keeps what is its own: backends, tiers, the gate, the
// deadline, the retry, the tool loop, accounting and the credential rules. pi-ai never sees a key: it gets
// the placeholder KEY_PLACEHOLDER and Edwin's own fetch (fetchFor), which posts to the backend's URL only,
// puts the key in the header only on its bound origin, refuses credential-bearing model redirects
// and retries rate limits by R12.13.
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
import { copyJson, isJsonObject } from './ai-tool-schema.mts';
import type { JsonObject } from './ai-tool-schema.mts';
import { ProtoError } from './proto.mts';
import { Aborted, jsonToScheme } from './threads.mts';
import type { IncomingHttpHeaders } from 'node:http';
import type { LookupFunction } from 'node:net';
import type { Server, Log, Lisp, SchemeValue, ModelsConfig, ModelBackendConfig } from './main.mts';
import type { Client } from './session.mts';
import type { WireMessage } from './proto.mts';
import type { SchemeGen, Thread } from './threads.mts';
import { installAi } from './ai.mts';

/* The evaluator S of src, outside this program's types like the rest of L. */
type Scheme = Lisp['S'];
/* A generator primitive's body: yields S.Block while it waits, returns R. */
type Gen<R> = Generator<SchemeValue, R, SchemeValue>;
type PrimFn = (args: SchemeValue[]) => SchemeValue;
type PrimGen = (args: SchemeValue[]) => SchemeGen;

/* ---------- backends and requests ---------- */
export type Backend = EdAIBackend<EdAIDaemonAdapter, Credential | false>;
type ChatBackend = EdAIBackend<EdAIHttpAdapter, Credential | false>;
type InfillBackend = EdAIBackend<'llama-infill', Credential | false>;
/* Tier name -> model (R12.6). */
export type Tiers = Record<string, string>;
export interface ImageInput { data: string; media_type?: string }
/* One message of a request: role user, assistant or system. */
export interface ChatMessage { role: string; content: string; images?: ImageInput[]; toolHistory?: ToolHistory }
export interface ToolSpec { name: string; description?: string; inputSchema?: unknown }
/* A model request (REQ of completeG), from a sample or from gptel. */
export interface ModelRequest {
  model: string | null; tier: string; system?: string; messages: ChatMessage[]; tools: ToolSpec[];
  maxTokens?: number; effort?: string | null; temperature?: number; caller: string;
}
type LegacyRequest = {
  request: ModelRequest;
  messages: { role: string; content: string; source?: SchemeValue }[];
  project?: SchemeValue;
};
export interface InfillRequest {
  model: string | null; tier: string; caller: string;
  prefix: string; suffix: string; context: ChatMessage[];
  maxTokens?: number; temperature?: number;
}
export interface ToolCallRequest { callId: string; name: string; input: unknown }
/* The callbacks of completeG: onText(full) synchronous, onTextG(full) between chunks, toolG(call) the tool's result. */
export interface ModelHooks {
  checkSend?: () => void;
  onText?: (full: string) => void;
  onTextG?: ((full: string) => SchemeGen) | null;
  toolG?: (call: ToolCallRequest) => Gen<string>;
}
export interface Usage { input: number; output: number }
export interface ModelResult { text: string; truncated: boolean; model: string | null; tier: string; usage: Usage; rounds: number }
export class RoundDelta {
  declare readonly text: string;
  constructor(text: string) { this.text = text; }
}
export interface RoundResult {
  reason: 'done' | 'length' | 'tools';
  calls: (Omit<ToolCallRequest, 'input'> & { input: JsonObject })[];
  toolBlocks?: ToolHistoryBlock[];
  usage: Usage | null;
}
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
  onResponse?: (status: number, headers: IncomingHttpHeaders) => Gen<ChunkHandler | null>;
  maxBodyBytes?: number; fixedLoopback?: boolean;
}
interface StartOptions {
  method: string; headers: Record<string, string>; body: string | undefined; ctl: Ctl;
  maxBodyBytes?: number; fixedLoopback?: boolean;
}
interface HttpStart { status: number; headers: IncomingHttpHeaders; queue: BodyQueue }
export interface HttpResult { status: number; headers: IncomingHttpHeaders; body: string; url: string }

/* ---------- pi-ai's shapes (the parts this file builds and reads) ---------- */
type PiApi = 'anthropic-messages' | 'openai-completions';
type PiText = { type: 'text'; text: string };
type PiImage = { type: 'image'; data: string; mimeType: string };
type PiToolCall = { type: 'toolCall'; id: string; name: string; arguments: Record<string, unknown>; argumentsError?: unknown };
export type ToolHistoryBlock = PiText | { type: 'toolCall'; id: string; name: string; arguments: JsonObject };
export interface ToolHistory {
  text: string;
  blocks: ToolHistoryBlock[];
  results: { id: string; name: string; text: string; isError: boolean; source: SchemeValue }[];
  bytes: number;
}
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
interface GateTicket { promise: Promise<void>; cancel: () => void }
interface WaitingTicket extends GateTicket { resolve: () => void; granted: boolean }

/* The SDK decodes asynchronously. Permit body reads only while it owes the consumer an event.
   A finite wire budget also bounds a single decoder burst. */
class RoundFlow {
  open = false;
  closed = false;
  bytes = 0;
  wake: (() => void) | undefined;
  declare readonly checkSend: () => void;
  beginReceive: (() => Gen<void>) | null;
  received = false;
  constructor(checkSend: () => void, beginReceive: () => Gen<void>) {
    this.checkSend = checkSend; this.beginReceive = beginReceive;
  }

  next(it: AsyncIterator<PiEvent>): Promise<IteratorResult<PiEvent>> {
    this.open = true;
    this.wake?.();
    return Promise.resolve(it.next()).finally(() => { this.open = false; });
  }
  wrap(res: Response, tooLarge: () => never): Response {
    if (!res.body) return res;
    const reader = res.body.getReader(), flow = this;
    return new Response(new ReadableStream<Uint8Array>({
      async pull(out) {
        while (!flow.open && !flow.closed) {
          const { promise, resolve } = Promise.withResolvers<void>();
          flow.wake = resolve; await promise;
        }
        flow.wake = undefined;
        if (flow.closed) { void reader.cancel().catch(() => {}); out.close(); return; }
        const { done, value } = await reader.read();
        if (done) { out.close(); return; }
        flow.bytes += value.byteLength;
        if (flow.bytes > 8 * 1024 * 1024) { void reader.cancel().catch(() => {}); tooLarge(); }
        out.enqueue(value);
      },
      cancel: () => reader.cancel(),
    }, { highWaterMark: 0 }), { status: res.status, statusText: res.statusText, headers: res.headers });
  }
  close() { this.closed = true; this.wake?.(); }
}

export const name = 'models';
export const MAX_CONCURRENT = 4;                     // R12.13
export const REQUEST_DEADLINE_MS = 10 * 60 * 1000;   // R12.13
export const RETRY_ATTEMPTS = 3;                     // R12.13
export const MAX_PROMPT_BYTES = 4 * 1024 * 1024;     // R12.7
const INFILL_TOKENS = 256, INFILL_OUTPUT_BYTES = 8 * 1024, INFILL_WIRE_BYTES = 256 * 1024;
const INFILL_DEADLINE_MS = 30_000;
export const MAX_ROUND_CALLS = 64;
export const MAX_TOOL_VALUE_BYTES = 128 * 1024;
export const MAX_TOOL_ROUNDS = 8;
export const USAGE_DAYS = 30;                        // R12.14
export const DEFAULT_TIERS = { default: 'claude-opus-5-5', quick: 'claude-haiku-5-5' };   // R12.3, R12.6
export const DEFAULT_BACKEND = 'anthropic';
const CALLER_RE = /^[a-z0-9-]{1,32}$/;
export const MAX_REDIRECTS = 5;
export const CREDENTIAL_NAME = /^[a-z0-9-]{1,32}$/;   // the names nix/module.nix accepts
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCM_FILE = path.join(HERE, '..', 'scm', 'models.scm');
/* gptel's commands, which frames load as well (scm/gptel.scm). */
const COMMANDS_FILE = path.join(HERE, '..', 'scm', 'gptel.scm');
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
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
const RETRY_STATUS = new Set([429, 503, 529]);
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
/* The headers that describe a request body (the fetch standard's request-body-header names, with the framing
   ones): a redirect that drops the body drops them too, so the next hop never waits for a body that is not sent. */
const BODY_HEADERS = ['content-length', 'transfer-encoding', 'content-type', 'content-encoding', 'content-language', 'content-location'];

/* ---------- credentials (R14.5–R14.7) ---------- */
/* The handle: a frozen object with the name and the origin and nothing else. The key is never a property. */
export class Credential {
  declare name: string; declare origin: string | null;
  constructor(name: string, origin: string | null) { this.name = name; this.origin = origin; Object.freeze(this); }
  __print() { return `#<credential ${this.name}>`; }
  toString() { return this.__print(); }
  toJSON() { return this.__print(); }
  [Symbol.for('nodejs.util.inspect.custom')]() { return this.__print(); }
}
export const credentialsDirectory = (): string | null => process.env.CREDENTIALS_DIRECTORY || null;
/* The key of handle C, read from its file now, or null when the directory or the file is missing or empty. */
export function readSecret(c: Credential): string | null {
  const dir = credentialsDirectory();
  if (!dir || !CREDENTIAL_NAME.test(c.name)) return null;
  try { const s = fs.readFileSync(path.join(dir, c.name), 'utf8').replace(/\r?\n$/, '').trim(); return s || null; } catch (e) { return null; }
}
export const originOf = (url: string): string | null => { try { return new URL(String(url)).origin; } catch (e) { return null; } };
export const isLoopback = (url: string): boolean => { try { return LOOPBACK.has(new URL(String(url)).hostname); } catch (e) { return false; } };
const loopbackLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (err, addresses) => {
    const local = addresses?.filter(({ address }) => LOOPBACK.has(address));
    if (err || !local?.length) callback(err ?? new Error('localhost did not resolve to loopback'), '');
    else if (options.all) callback(null, local);
    else callback(null, local[0].address, local[0].family);
  });
};
const isChatBackend = (b: EdAIBackend): b is ChatBackend => b.adapter === 'anthropic' || b.adapter === 'openai-chat';

export const validToolIdentifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);

// Validate before reaching the SDK (which repairs unmatched calls). Both supported
// providers require object arguments and matching, nonempty call IDs.
function readToolBlocks(input: PiAssistant['content']): ToolHistoryBlock[] | undefined {
  if (!Array.isArray(input) || input.length > 1024) return undefined;
  const ids = new Set<string>(), blocks: ToolHistoryBlock[] = [];
  let budget = MAX_PROMPT_BYTES;
  for (const block of input) {
    if (!block || typeof block !== 'object') return undefined;
    if (block.type === 'thinking') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      if (block.text.length > budget || (budget -= Buffer.byteLength(block.text)) < 0) return undefined;
      blocks.push({ type: 'text', text: block.text });
      continue;
    }
    if (block.type !== 'toolCall') return undefined;
    const { id, name } = block;
    if (block.argumentsError || !validToolIdentifier(id) || !validToolIdentifier(name) || ids.has(id) || ids.size >= MAX_ROUND_CALLS)
      return undefined;
    let args;
    try { args = copyJson(block.arguments); }
    catch { return undefined; }
    if (!isJsonObject(args) || (budget -= Buffer.byteLength(JSON.stringify(args))) < 0) return undefined;
    ids.add(id);
    blocks.push({ type: 'toolCall', id, name, arguments: args });
  }
  return ids.size ? blocks : undefined;
}

/* ---------- a gate of N slots (R12.13) ---------- */
export class Gate {
  declare n: number; declare busy: number; declare waiters: WaitingTicket[];
  constructor(n: number) { this.n = n; this.busy = 0; this.waiters = []; }
  /* A ticket: its promise resolves when a slot is free. cancel() is for a ticket whose holder will not use the
     slot (its thread was interrupted while it waited): it withdraws a ticket still waiting, and gives back a slot
     already granted, which nobody would release otherwise. */
  acquire(): GateTicket {
    if (this.busy < this.n) { this.busy++; let held = true; return { promise: Promise.resolve(), cancel: () => { if (held) { held = false; this.release(); } } }; }
    const t = {} as WaitingTicket; t.granted = false; t.promise = new Promise<void>(r => { t.resolve = r; }); this.waiters.push(t);
    t.cancel = () => { const i = this.waiters.indexOf(t); if (i >= 0) this.waiters.splice(i, 1); else if (t.granted) { t.granted = false; this.release(); } };
    return t;
  }
  release() { const w = this.waiters.shift(); if (w) { w.granted = true; w.resolve(); } else this.busy = Math.max(0, this.busy - 1); }
  get queued() { return this.waiters.length; }
}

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
const retryAfterMs = (h: string | undefined): number | null => {
  if (!h) return null;
  const n = Number(h); if (Number.isFinite(n)) return Math.max(0, n * 1000);
  const d = Date.parse(h); return Number.isFinite(d) ? Math.max(0, d - Date.now()) : null;
};

/* The engine: a generator over Node's http/https, used by `http-request` and by the model calls. It yields
   S.Block while it waits, and never puts a header value in a message or a condition. */
export class Http {
  declare S: Scheme; declare log: Log;
  constructor(S: Scheme, log: Log) { this.S = S; this.log = log; }
  err(kind: string, msg: string, irritants: SchemeValue[] = []): SchemeValue { return new this.S.SchemeError(kind, msg, irritants); }
  /* Refuse what R14.4 and R15.4 forbid. */
  checkUrl(url: string, who: string): URL {
    let u: URL;
    if (!/^https?:\/\/[^/?#\\]/i.test(url) || /[\\\p{Cc}\p{Cf}\p{Cs}\s]/u.test(url))
      throw this.err('http-error', `${who}: expected an absolute HTTP(S) URL without whitespace or user information`);
    try { u = new URL(url); } catch { throw this.err('http-error', `${who}: invalid URL`); }
    if (u.username || u.password || /^https?:\/\/[^/?#]*@/i.test(url))
      throw this.err('http-error', `${who}: credentials do not belong in URLs`);
    if (u.protocol === 'http:') { if (!LOOPBACK.has(u.hostname)) throw this.err('http-error', `${who}: plain http is allowed to loopback only (${u.host})`); }
    else if (u.protocol !== 'https:') throw this.err('http-error', `${who}: ${u.protocol} is not http or https`);
    return u;
  }
  /* Start one request; resolves to {status, headers, queue} once the response headers arrive. CTL.req holds
     the live request so the caller can destroy it when its thread is interrupted. */
  start(u: URL, { method, headers, body, ctl, maxBodyBytes, fixedLoopback }: StartOptions): Promise<HttpStart> {
    return new Promise((resolve, reject) => {
      if (ctl.timedOut) { reject(this.err('timeout', `the request to ${u.host} passed its deadline`)); return; }
      const mod = u.protocol === 'https:' ? https : http;
      let settled = false;
      const fail = (e: unknown) => { if (settled) return; settled = true; reject(e); };
      /* The condition for a connection that ends early: the thread's own cancel or deadline, else an HTTP error. */
      const reason = (what: string) => (ctl.timedOut ? this.err('timeout', `the request to ${u.host} passed its deadline`) : ctl.aborted ? this.err('cancelled', 'the request was cancelled') : this.err('http-error', what));
      // Avoid reusing any socket opened by requests without the loopback-only lookup.
      const connect = fixedLoopback ? { agent: false as const, lookup: u.hostname === 'localhost' ? loopbackLookup : undefined } : undefined;
      const req = mod.request(u, { method, headers, ...connect }, res => {
        settled = true;
        const q = new BodyQueue();
        res.setEncoding('utf8');
        let bytes = 0;
        res.on('data', (d: string) => {
          if (maxBodyBytes !== undefined && (bytes += Buffer.byteLength(d)) > maxBodyBytes) {
            q.fail(this.err('http-error', 'HTTP response exceeded its size limit'));
            res.destroy();
          } else q.push(d);
        });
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
     credentialPrefix, timeoutMs, ctl (a Ctl), who, maxBodyBytes, fixedLoopback (no redirects), onResponse.
     ONCHUNK, if given, is called with each body chunk as it arrives (then the returned body is '').
     OPTS.onResponse(status, headers) runs before reading and can select the chunk handler. */
  *requestG(opts: HttpRequestOptions, onChunk?: ChunkHandler | null): Gen<HttpResult> {
    const S = this.S, who = opts.who || 'http-request';
    const ctl = opts.ctl;
    let url = String(opts.url), method = (opts.method || 'GET').toUpperCase(), body = opts.body;
    const cred = opts.credential ?? null;
    let u = this.checkUrl(url, who);
    if (opts.fixedLoopback && (!LOOPBACK.has(u.hostname) || u.username || u.password))
      throw this.err('http-error', `${who}: expected a loopback URL without user information`);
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
      const r: HttpStart = yield new S.Block(this.start(u, { method, headers, body, ctl, maxBodyBytes: opts.maxBodyBytes,
        fixedLoopback: opts.fixedLoopback }), `${who} ${u.host}`);
      if (opts.fixedLoopback && r.status >= 300 && r.status < 400)
        throw this.err('http-error', `${who}: redirects are not allowed`);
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
      const handler = opts.onResponse ? yield* opts.onResponse(r.status, r.headers) : onChunk;
      let text = '';
      for (;;) {
        const chunk: string | null = yield new S.Block(r.queue.next(), `${who} body from ${u.host}`);
        if (chunk === null) break;
        if (handler) { const v = handler(chunk); if (v && typeof v.next === 'function') yield* v; } else text += chunk;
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

const parseJSON = <T = unknown,>(s: string): T | null => { try { return JSON.parse(s); } catch (e) { return null; } };
// Provider and SDK error text is untrusted: it can contain request headers, prompts, or controls.
const modelHttpError = (status: number) => `AI upstream HTTP ${status}`;

/* A llama.cpp stream uses SSE data records; line and record boundaries may cross TCP chunks. */
class SseParser {
  private parts: string[] = [];
  private data: string[] = [];
  private skipLF = false;

  *push(chunk: string): Generator<string> {
    let at = this.skipLF && chunk.startsWith('\n') ? 1 : 0;
    const breaks = /\r\n|[\r\n]/g;
    this.skipLF = false;
    breaks.lastIndex = at;
    for (let br; (br = breaks.exec(chunk));) {
      const piece = chunk.slice(at, br.index);
      at = breaks.lastIndex;
      let line = piece;
      if (this.parts.length) {
        this.parts.push(piece);
        line = this.parts.join('');
        this.parts.length = 0;
      }
      if (!line) {
        if (this.data.length) {
          const event = this.data.join('\n');
          this.data.length = 0;
          yield event;
        }
      } else if (line === 'data') this.data.push('');
      else if (line.startsWith('data:')) this.data.push(line.slice(line[5] === ' ' ? 6 : 5));
      this.skipLF = at === chunk.length && br[0] === '\r';
    }
    if (at < chunk.length) this.parts.push(chunk.slice(at));
  }
}

// Keep line breaks/indentation but do not render terminal, bidi or other format controls.
const safeInsertion = (s: string) => s.replace(/(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, '');
const ZERO_USAGE: PiUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/* ---------- the module ---------- */
export class Models {
  declare server: Server; declare log: Log; declare L: Lisp; declare S: Scheme;
  declare cfg: ModelsConfig;
  declare credentials: Map<string, string | null>;
  declare catalog: EdAIBackendRegistry;
  declare backends: ReadonlyMap<string, Backend>;
  declare headers: WeakMap<EdAIBackend, Record<string, string>>;
  declare gate: Gate; declare http: Http; declare usageFile: string;
  declare streams: Map<Client, Map<string, SampleStream>>;
  declare requests: Map<number, RequestRecord>;
  declare stopped: boolean;
  constructor(server: Server) {
    this.server = server; this.log = server.log; this.L = server.L; this.S = server.L.S;
    this.cfg = server.cfg.models && typeof server.cfg.models === 'object' ? server.cfg.models : {};
    this.credentials = new Map();                       // name -> origin (R14.4 binding)
    this.catalog = globalThis.EdAIBackends;
    this.backends = this.catalog.entries as ReadonlyMap<string, Backend>; // the HTTP host admits only daemon adapters
    this.headers = new WeakMap();
    this.gate = new Gate(MAX_CONCURRENT);
    this.http = new Http(this.S, this.log);
    this.usageFile = path.join(server.cfg.stateDir, 'usage.jsonl');
    this.streams = new Map();                           // connection -> sid -> sample stream
    this.requests = new Map();                          // thread id -> {backend, model, tier, caller, startedAt}
    this.stopped = false;
  }

  /* ---------- configuration (R12.3, §15.2) ---------- */
  configure() {
    const c = this.cfg;
    const tiers: Tiers = c.tiers && typeof c.tiers === 'object' && Object.keys(c.tiers).length ? { ...c.tiers } : { ...DEFAULT_TIERS };
    this.bindBackend(DEFAULT_BACKEND, 'anthropic', c.anthropic ?? {}, tiers);
    if (c.openai?.baseUrl) this.bindBackend('openai', 'openai-chat', c.openai, tiers);

    /* edit.credentials: more LoadCredential entries, each bound to an origin (R14.4). */
    for (const [nm, e] of Object.entries(c.credentials && typeof c.credentials === 'object' ? c.credentials : {})) {
      if (!CREDENTIAL_NAME.test(nm) || !e) throw this.http.err('user-error', 'Invalid configured model credential');
      const u = this.http.checkUrl(e.origin, 'models.credentials');
      if (!/^https?:\/\/[^/?#%]+\/?$/i.test(e.origin) || u.pathname !== '/' || u.search || u.hash)
        throw this.http.err('user-error', 'Model credential configuration requires an exact origin, not a URL path');
      this.bindCredentialOrigin(nm, u.origin);
    }
  }
  private bindCredentialOrigin(name: string, origin: string) {
    if (this.credentials.has(name) && this.credentials.get(name) !== origin)
      throw this.http.err('credential-origin', 'A model credential cannot be bound to multiple origins');
    this.credentials.set(name, origin);
  }
  bindBackend(bname: string, adapter: EdAIHttpAdapter, b: ModelBackendConfig, tiers: Tiers) {
    const endpoint = this.catalog.endpointFor(adapter, b.baseUrl);
    let credential = null;
    if (b.credential) {
      if (!CREDENTIAL_NAME.test(String(b.credential))) { this.log.warn('models', { backend: bname, event: 'ignored credential', reason: 'bad name' }); }
      else {
        const origin = this.http.checkUrl(endpoint, 'models').origin;
        this.bindCredentialOrigin(String(b.credential), origin);
        credential = new Credential(String(b.credential), origin);
      }
    }
    const models = [...new Set(Object.values(tiers).map(String))];
    this.catalog.register(this.catalog.create(bname, adapter, endpoint, tiers.default ?? models[0] ?? false,
      credential ?? false, this.S.NIL, models, tiers));
  }
  /* (credential NAME): the handle, or a condition. */
  credential(nm: SchemeValue): Credential {
    const S = this.S;
    if (typeof nm !== 'string') throw S.typeErr('string', nm, 'credential');
    const origin = this.credentials.get(nm);
    if (!origin) throw new S.SchemeError('user-error', `credential: no credential named ${JSON.stringify(nm)} is configured (edit.json models.credentials)`, []);
    return new Credential(nm, origin);
  }
  /* R12.4: a backend is usable with a readable credential, or with none on a loopback origin (a local server). */
  usable(b: Backend | null | undefined): boolean {
    if (!b) return false;
    if (b.credential) return readSecret(b.credential) !== null;
    return isLoopback(b.endpoint);
  }
  backendNamed(x: SchemeValue, who = 'gptel'): ChatBackend {
    const nm = x instanceof this.S.Sym ? x.name : typeof x === 'string' ? x : null;
    const b = this.catalog.is(x) ? x : nm ? this.backends.get(nm) : undefined;
    if (b && isChatBackend(b)) return b;
    if (b) throw new this.S.SchemeError('user-error', `${who}: adapter ${b.adapter} is not a chat backend`, []);
    throw new this.S.SchemeError('user-error', `${who}: no backend named ${nm === null ? this.S.write(x) : JSON.stringify(nm)} (gptel-backends lists them)`, []);
  }
  infillBackend(x: SchemeValue): InfillBackend {
    const nm = x instanceof this.S.Sym ? x.name : typeof x === 'string' ? x : null;
    const b = this.catalog.is(x) ? x : nm ? this.backends.get(nm) : undefined;
    if (b?.adapter !== 'llama-infill' || this.backends.get(b.name) !== b)
      throw new this.S.SchemeError('user-error', 'ai-complete: expected a registered llama-infill backend', []);
    return b as InfillBackend;
  }
  *chatBackends(): IterableIterator<ChatBackend> {
    for (const b of this.backends.values()) if (isChatBackend(b)) yield b;
  }
  currentBackend(): ChatBackend | null {
    let nm: string | null = null;
    try { const v = this.L.get('gptel-backend'); nm = v instanceof this.S.Sym ? v.name : typeof v === 'string' ? v : null; } catch (e) { /* unbound */ }
    const preferred = nm ? this.backends.get(nm) : undefined;
    if (preferred && isChatBackend(preferred)) return preferred;
    const fallback = this.backends.get(DEFAULT_BACKEND);
    return fallback && isChatBackend(fallback) ? fallback : this.chatBackends().next().value ?? null;
  }
  /* The backend a request may use now: the current one when usable, else a user-error naming what is missing (R12.4). */
  requireUsable<B extends Backend>(b: B, who: string): B {
    if (this.usable(b)) return b;
    const S = this.S;
    if (b.credential) throw new S.SchemeError('user-error', `${who}: backend ${b.name} has no usable credential: ${b.credential.__print()} is not loaded (LoadCredential)`, []);
    throw new S.SchemeError('user-error', `${who}: backend ${b.name} at ${originOf(b.endpoint)} has no credential and is not local`, []);
  }
  backendInfo(b: Backend) {
    return { name: b.name, kind: b.adapter === 'openai-chat' ? 'openai' : b.adapter, url: b.endpoint,
      origin: originOf(b.endpoint), credential: b.credential ? b.credential.name : null,
      models: b.models, tiers: b.tiers, usable: this.usable(b) };
  }
  /* R12.6: a listed model overrides the requested tier, then the configured default. */
  resolve(b: Backend, requestedTier: unknown, model: unknown): { model: string | null; tier: string } {
    const tier = typeof requestedTier === 'string' && b.tiers[requestedTier] ? requestedTier : 'default';
    return { tier, model: typeof model === 'string' && model && b.models.includes(model) ? model : b.tiers[tier] || b.model || null };
  }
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
    this.requireUsable(b, 'ai-request');
    if (!isLoopback(b.endpoint) && (req.tools.length || req.messages.some(m => m.toolHistory)))
      throw new this.S.SchemeError('user-error', 'AI request refused: tool specs and history are loopback-only', []);
    return yield* this.trackG(b, req, function* (self, abort, deadline, usage) {
      const flow = new RoundFlow(checkSend, beginReceive);
      const close = () => flow.close();
      abort.signal.addEventListener('abort', close, { once: true });
      try {
        const msg = yield* self.callG(b, req, self.contextOf(b, req, true), abort, deadline, usage, {}, undefined, flow);
        const reason = msg.stopReason === 'toolUse' ? 'tools' : msg.stopReason === 'length' ? 'length' : 'done';
        const calls: RoundResult['calls'] = [];
        let toolBlocks: ToolHistoryBlock[] | undefined;
        if (reason === 'tools') {
          if (!isLoopback(b.endpoint)) throw new self.S.SchemeError('http-error', 'AI remote round unexpectedly stopped for tools', []);
          toolBlocks = readToolBlocks(msg.content);
          if (!toolBlocks) throw new self.S.SchemeError('http-error', 'AI round returned invalid tool blocks', []);
          for (const c of toolBlocks) if (c.type === 'toolCall') calls.push({ callId: c.id, name: c.name, input: c.arguments });
        }
        return { reason, calls, toolBlocks, usage: msg.usage.totalTokens || usage.input || usage.output ? usage : null };
      } finally { abort.signal.removeEventListener('abort', close); close(); }
    }, true);
  }

  *infillG(b: InfillBackend, req: InfillRequest, checkSend: () => void, beginReceive: () => Gen<void>): Gen<RoundResult> {
    const { S } = this;
    const who = 'ai-complete';
    const fail = (reason: string): never => { throw new S.SchemeError('http-error', `${who}: ${reason}`, []); };
    const promptTooLarge = () => new S.SchemeError('user-error', 'ai-complete: exceeded prompt byte budget', []);
    let budget = MAX_PROMPT_BYTES - Buffer.byteLength(req.prefix) - Buffer.byteLength(req.suffix);
    if (budget < 0) throw promptTooLarge();
    for (const { content } of req.context) if ((budget -= Buffer.byteLength(content)) < 0) throw promptTooLarge();
    return yield* this.trackG<RoundResult>(b, req, function* (self, abort, deadline) {
      const ctl = new Ctl(), cancel = () => ctl.destroy();
      abort.signal.addEventListener('abort', cancel, { once: true });
      let stopped = false, length = false, bytes = 0;
      const parser = new SseParser();
      try {
        checkSend(); self.infillBackend(b);
        abort.signal.throwIfAborted();
        const body = JSON.stringify({
          input_prefix: req.prefix, input_suffix: req.suffix,
          input_extra: req.context.map(({ content }, i) => ({ filename: `context-${i + 1}`, text: content })),
          model: req.model ?? undefined, stream: true,
          n_predict: Math.min(req.maxTokens ?? INFILL_TOKENS, INFILL_TOKENS), temperature: req.temperature,
        });
        if (Buffer.byteLength(body) > MAX_PROMPT_BYTES) throw promptTooLarge();
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new S.SchemeError('timeout', 'AI completion passed its deadline', []);
        yield* self.http.requestG({ url: b.endpoint, method: 'POST', credential: b.credential || null, who, body, ctl,
          headers: { ...self.headers.get(b), 'content-type': 'application/json', accept: 'text/event-stream' },
          timeoutMs: remaining, fixedLoopback: true, maxBodyBytes: INFILL_WIRE_BYTES,
          *onResponse(status, headers) {
            abort.signal.throwIfAborted();
            if (status < 200 || status >= 300) fail(`upstream HTTP ${status}`);
            yield* beginReceive();
            abort.signal.throwIfAborted();
            if (headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'text/event-stream')
              fail('expected an event stream');
            return function* (chunk: string): Gen<void> {
              abort.signal.throwIfAborted();
              for (const data of parser.push(chunk)) {
                if (stopped && data === '[DONE]') continue;
                const event = parseJSON<{ content?: unknown; stop?: unknown; stop_type?: unknown; error?: unknown }>(data);
                if (stopped || !event || event.error !== undefined || (event.content !== undefined && typeof event.content !== 'string')
                    || (event.stop !== undefined && typeof event.stop !== 'boolean') || (event.content === undefined && event.stop !== true))
                  return fail('invalid completion stream event');
                if (event.stop === true) { stopped = true; length = event.stop_type === 'limit'; }
                const text = typeof event.content === 'string' ? safeInsertion(event.content) : '';
                if (!text) continue;
                if ((bytes += Buffer.byteLength(text)) > INFILL_OUTPUT_BYTES) fail('completion exceeded its output size limit');
                yield new RoundDelta(text);
                abort.signal.throwIfAborted();
              }
            };
          },
        });
        abort.signal.throwIfAborted();
        if (!stopped) fail('completion stream ended without a provider stop');
        return { reason: length ? 'length' : 'done', calls: [], usage: null };
      } catch (e) {
        abort.signal.throwIfAborted();
        throw e;
      } finally { abort.signal.removeEventListener('abort', cancel); ctl.destroy(); }
    }, true, INFILL_DEADLINE_MS);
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
      hooks: ModelHooks, full?: (round: string) => string, flow?: RoundFlow): Gen<PiAssistant> {
    const S = this.S;
    const pi: PiApis = yield new S.Block(loadPi(), 'loading pi-ai');
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new S.SchemeError('timeout', `the model request to ${b.name} passed its ${REQUEST_DEADLINE_MS / 60000} min deadline`, []);
    const state: CallState = { failure: null, status: 0 };
    let timedOut = false;
    const timer = flow ? undefined : setTimeout(() => { timedOut = true; abort.abort(); }, remaining).unref();
    try {
      const options: Record<string, unknown> = {
        apiKey: KEY_PLACEHOLDER, signal: abort.signal, fetch: this.fetchFor(b, state, deadline, flow, hooks.checkSend), maxRetries: 0,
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
        if (flow) abort.signal.throwIfAborted();
        const r: IteratorResult<PiEvent> = yield new S.Block(flow ? flow.next(it) : it.next(), `gptel ${b.name} ${hostOf(b.endpoint)}`);
        if (flow) {
          abort.signal.throwIfAborted();
          if (flow.received && flow.beginReceive) {
            const notify = flow.beginReceive; flow.beginReceive = null;
            yield* notify();
            abort.signal.throwIfAborted();
          }
        }
        if (r.done) break;
        if (r.value.type !== 'text_delta' || !r.value.delta) continue;
        if (flow) yield new RoundDelta(r.value.delta);
        else if (full && (hooks.onText || hooks.onTextG)) {
          round += r.value.delta;
          const t = full(round);
          hooks.onText?.(t);
          if (hooks.onTextG) yield* hooks.onTextG(t);
        }
      }
      const msg: PiAssistant = yield new S.Block(es.result(), `gptel ${b.name} result`);
      if (flow) abort.signal.throwIfAborted();
      usage.input += msg.usage.input || 0; usage.output += msg.usage.output || 0;
      if (msg.stopReason !== 'error' && msg.stopReason !== 'aborted') {
        if (flow && !msg.rawStopReason) throw new S.SchemeError('http-error', 'AI stream ended without a provider stop', []);
        return msg;
      }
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
  fetchFor(b: Backend, state: CallState, deadline: number, flow?: RoundFlow, checkSend?: () => void): typeof fetch {
    const S = this.S, who = `gptel ${b.name}`, cred = b.credential;
    const fail = (e: SchemeValue): never => { state.failure = e; throw e; };
    return async (_input, init = {}) => {
      let u = this.http.checkUrl(b.endpoint, who);
      if (cred && u.origin !== cred.origin) fail(this.http.err('credential-origin', `${who}: ${cred.__print()} is bound to ${cred.origin}, not ${u.origin}`, [cred]));
      const base = new Headers(init.headers);
      for (let attempt = 0; ; attempt++) {
        let method = (init.method || 'POST').toUpperCase(), body = init.body;
        for (let hop = 0; ; hop++) {
          try { flow?.checkSend(); checkSend?.(); } catch (e) { return fail(e); }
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
            if (cred || flow || checkSend) return fail(this.http.err('http-error', 'AI model request refused a redirect'));
            u = this.http.checkUrl(next.href, who);
            if ((res.status === 301 || res.status === 302 || res.status === 303) && method !== 'GET' && method !== 'HEAD') { method = 'GET'; body = undefined; }
            continue;
          }
          if (res.ok) {
            if (!flow) return res;
            flow.received = true;
            return flow.wrap(res, () => fail(this.http.err('http-error', 'AI round exceeded its response size limit')));
          }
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
          ...options, apiKey: KEY_PLACEHOLDER, fetch: this.fetchFor(b, state, deadline, undefined, checkSend), maxRetries: 0,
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
  contextOf(b: ChatBackend, req: ModelRequest, includeToolHistory = false): PiContext {
    const now = Date.now();
    const msgs: PiMessage[] = [];
    for (const m of req.messages) {
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      const text = typeof m.content === 'string' ? m.content : '';
      const last = msgs[msgs.length - 1];
      const history = includeToolHistory ? m.toolHistory : undefined;
      if (history) {
        const assistant: PiAssistant = { role: 'assistant', content: history.blocks, api: PI_API[b.adapter],
          provider: b.adapter === 'anthropic' ? 'anthropic' : 'openai', model: req.model || '',
          usage: ZERO_USAGE, stopReason: 'toolUse', timestamp: now };
        if (b.adapter === 'anthropic' && last?.role === 'assistant') {
          // Merge adjacent assistant text into the tool turn without changing block order.
          assistant.content = [...last.content, ...assistant.content];
          msgs[msgs.length - 1] = assistant;
        } else msgs.push(assistant);
        for (const result of history.results)
          msgs.push({ role: 'toolResult', toolCallId: result.id, toolName: result.name,
            content: [{ type: 'text', text: result.text }], isError: result.isError, timestamp: now });
        continue;
      }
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
    if (b.adapter === 'anthropic' && lastRole !== 'user' && lastRole !== 'toolResult')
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
    this.catalog.useHost({
      credential(value, legacy) {
        if (value === false || value instanceof Credential) return value;
        if (legacy && typeof value === 'string') throw new S.SchemeError('user-error', ':key takes a (credential NAME) handle, never a string (R12.2)', []);
        throw new S.SchemeError('wrong-type-argument', 'expected a (credential NAME) handle or #f', []);
      },
      bind: (b, options) => {
        if (!isChatBackend(b) && b.adapter !== 'llama-infill')
          throw new S.SchemeError('user-error', `ai-register-backend!: adapter ${b.adapter} is not available in edwind`, []);
        const url = this.http.checkUrl(b.endpoint, 'ai-register-backend!');
        if (b.adapter === 'llama-infill' && (!isLoopback(url.href) || url.username || url.password))
          throw new S.SchemeError('user-error', 'ai-register-backend!: llama-infill needs a loopback URL without user information', []);
        const cred = b.credential;
        if (cred !== false && !(cred instanceof Credential)) throw new S.SchemeError('wrong-type-argument', 'expected a (credential NAME) handle or #f', []);
        if (cred && cred.origin !== url.origin)
          throw new S.SchemeError('credential-origin', `${cred.__print()} is bound to ${cred.origin}, not ${url.origin}`, [cred]);
        if (options.headers) this.headers.set(b, options.headers);
      },
    });
    this.configure();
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
